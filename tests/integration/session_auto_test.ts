// SPDX-License-Identifier: LGPL-3.0-only
import { v1NativeTests } from "../support/native-contract.ts";
const test = v1NativeTests(
  "V1 task/bash helper and permission/status wire shapes",
  ["tests/integration/v2-actions_test.ts#OC2P2"],
);
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { PermissionActivityPage, PermissionRequest } from "@otk/protocol";
import { FakeLlm } from "../support/fake-llm.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";
import { FreezeProxy } from "../support/freeze-proxy.ts";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import { RequestFailure } from "@otk/client";

test("U9 stock session auto-approve executes bash and helpers with every OTK connection closed, survives restart and off restores waiting", async () => {
  const fake = new FakeLlm(), oc = await OpencodeTest.start(fake);
  const proxy = new FreezeProxy(oc.port);
  const state = join(oc.root, "auto-sidecar-state");
  const options = {
    state: { path: state },
    harness: {
      url: `http://127.0.0.1:${proxy.port}`,
      db: oc.db,
      heartbeattimeout: 180,
    },
  };
  let server: SidecarTest | undefined, client: WsClient | undefined;
  const connect = async () => {
    const c = new WsClient(server!.url);
    c.lease({ directory: oc.directory, crumbs: [], rows: [] });
    await c.connect();
    await c.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    return c;
  };
  const create = (title: string) =>
    oc.session<{ id: string }>("/session", { method: "POST", body: { title } });
  const prompt = (id: string, text: string) =>
    oc.request(`/session/${id}/prompt_async`, {
      method: "POST",
      body: { parts: [{ type: "text", text }] },
    });
  const observedPermission = (sessionID: string, requestID: string) =>
    waitFor(
      () => client!.rpc<PermissionRequest[]>("permission.list", { sessionID }),
      (rows) =>
        rows.some((row) => row.sessionID === sessionID && row.id === requestID),
      60_000,
    );
  const bash = (name: string) => ({
    tool: {
      name: "bash",
      input: {
        command: `printf ${name} > ${name}.txt; printf ${name}`,
        description: name,
      },
    },
  });
  const outcome = async (id: string, name: string) => {
    await waitFor(
      () => Deno.readTextFile(join(oc.directory, `${name}.txt`)),
      (text) => text === name,
      60_000,
    );
    const messages = await waitFor(
      () =>
        oc.request<
          {
            parts: {
              type: string;
              state?: { status: string; output?: string };
            }[];
          }[]
        >(`/session/${id}/message`),
      (rows) =>
        rows.some((row) =>
          row.parts.some((part) =>
            part.type === "tool" && part.state?.status === "completed" &&
            part.state.output === name
          )
        ),
      60_000,
    );
    assert(messages.length > 0);
    await waitFor(
      () => oc.request<Record<string, unknown>>("/session/status"),
      (value) => !value[opencodeV1SessionID.decode(id)],
      60_000,
    );
  };
  try {
    server = await SidecarTest.start(oc, options);
    client = await connect();
    const root = await create("Unattended session"),
      other = await create("Unrelated session");
    const initial = await client.wait((frame) => frame.t === "approvals");
    assert(initial.t === "approvals");
    assertEquals(initial.approvals.enabled, []);
    await client.rpc("permission.auto", { sessionID: root.id, enabled: true });
    await client.close();
    client = undefined;
    // No browser is ever launched, and no OTK WebSocket/content subscription remains.
    fake.queue(bash("root-auto"), { chunks: ["Root finished"] });
    await prompt(root.id, "Run the unattended root command");
    await outcome(root.id, "root-auto");
    fake.queue(
      {
        tool: {
          name: "task",
          input: {
            subagent_type: "general",
            description: "Unattended helper",
            prompt: "Run the scripted helper command",
          },
        },
      },
      bash("child-auto"),
      { chunks: ["Helper finished"] },
      { chunks: ["Parent finished"] },
    );
    await prompt(root.id, "Delegate the unattended helper command");
    const children = await waitFor(
      () => oc.sessionList<{ id: string }>(`/session/${root.id}/children`),
      (rows) => rows.length > 0,
      60_000,
    );
    await outcome(children[0].id, "child-auto");
    await waitFor(
      () => oc.request<Record<string, unknown>>("/session/status"),
      (value) => !value[root.nativeID],
      60_000,
    );
    // Native pending state can precede OTK's event-fed inventory. Hold that
    // boundary deliberately; native readiness is not permission-reply readiness.
    proxy.freeze();
    fake.queue(bash("unrelated-waits"), { chunks: ["Unrelated rejected"] });
    await prompt(other.id, "This unrelated request must wait");
    const unrelated = await waitFor(
      () => oc.request<PermissionRequest[]>("/permission"),
      (rows) => rows.some((row) => row.sessionID === other.nativeID),
      60_000,
    );
    // Exercise a valid slow boundary beyond the ordinary 25-second byte watchdog.
    // Traffic must stay frozen through connect and the empty-inventory check.
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    assertEquals(
      await Deno.stat(join(oc.directory, "unrelated-waits.txt")).then(
        () => true,
        () => false,
      ),
      false,
    );
    client = await connect();
    const request = unrelated.find((row) => row.sessionID === other.nativeID)!;
    assertEquals(
      await client.rpc("permission.list", { sessionID: other.id }),
      [],
    );
    proxy.thaw();
    await observedPermission(other.id, request.id);
    await client.rpc("permission.reply", {
      sessionID: other.id,
      requestID: request.id,
      optionId: "reject",
      message: "Unrelated scope stays manual",
    });
    await waitFor(
      () => oc.request<Record<string, unknown>>("/session/status"),
      (value) => !value[other.nativeID],
      60_000,
    );
    await client.close();
    client = undefined;
    await server.stop();
    server = undefined;
    fake.queue(bash("restart-auto"), { chunks: ["Restart finished"] });
    await prompt(root.id, "Wait for the restarted sidecar");
    await waitFor(
      () => oc.request<PermissionRequest[]>("/permission"),
      (rows) => rows.some((row) => row.sessionID === root.nativeID),
      60_000,
    );
    assertEquals(
      await Deno.stat(join(oc.directory, "restart-auto.txt")).then(
        () => true,
        () => false,
      ),
      false,
    );
    server = await SidecarTest.start(oc, options);
    await outcome(root.id, "restart-auto");
    client = await connect();
    const restored = await client.wait((frame) => frame.t === "approvals");
    assert(restored.t === "approvals");
    assertEquals(restored.approvals.enabled, [root.id]);
    const helperRejected = await assertRejects(
      () =>
        client!.rpc("permission.auto", {
          sessionID: children[0].id,
          enabled: true,
        }),
      RequestFailure,
    );
    assertEquals(helperRejected.failure.code, "permission");
    const activity = await waitFor(
      () =>
        client!.rpc<PermissionActivityPage>("permission.activity", {
          sessionID: root.id,
        }),
      (page) =>
        page.entries.filter((row) =>
          row.source === "auto" && row.outcome === "confirmed"
        ).length === 3,
    );
    assertEquals(
      new Set(activity.entries.map((row) => row.request.id)).size,
      3,
    );
    assert(
      activity.entries.some((row) => row.request.sessionID === children[0].id),
    );
    assert(
      activity.entries.every((row) =>
        row.reply === "once" && row.owner === root.id
      ),
    );
    const otherActivity = await client.rpc<PermissionActivityPage>(
      "permission.activity",
      { sessionID: other.id },
    );
    assertEquals(
      otherActivity.entries.map((row) => [row.source, row.reply, row.message]),
      [["manual", "reject", "Unrelated scope stays manual"]],
    );
    const disconnectedAt = client.frames.length;
    proxy.freeze();
    proxy.disconnect();
    await waitFor(
      () => client!.frames.slice(disconnectedAt),
      (frames) =>
        frames.some((frame) =>
          frame.t === "harness" && frame.state !== "connected"
        ),
      60_000,
    );
    await client.rpc("permission.auto", { sessionID: root.id, enabled: false });
    const offlineActivity = await client.rpc<PermissionActivityPage>(
      "permission.activity",
      { sessionID: root.id },
    );
    assertEquals(
      offlineActivity.entries.map((row) => row.request.id),
      activity.entries.map((row) => row.request.id),
      "Stored activity stays readable while the native server is offline",
    );
    await client.close();
    client = undefined;
    proxy.thaw();
    fake.queue(bash("off-waits"), {
      chunks: ["Off request manually accepted"],
    });
    await prompt(root.id, "Off must wait for a new manual permission");
    const waiting = await waitFor(
      () => oc.request<PermissionRequest[]>("/permission"),
      (rows) => rows.some((row) => row.sessionID === root.nativeID),
      60_000,
    );
    assertEquals(
      await Deno.stat(join(oc.directory, "off-waits.txt")).then(
        () => true,
        () => false,
      ),
      false,
    );
    client = await connect();
    await observedPermission(
      root.id,
      waiting.find((row) => row.sessionID === root.nativeID)!.id,
    );
    await client.rpc("permission.reply", {
      sessionID: root.id,
      requestID: waiting.find((row) => row.sessionID === root.nativeID)!.id,
      optionId: "once",
    });
    await outcome(root.id, "off-waits");
    const deleted = await create("Delete explicit auto policy");
    await client.rpc("permission.auto", {
      sessionID: deleted.id,
      enabled: true,
    });
    const deletionAt = client.frames.length;
    await oc.request(`/session/${deleted.id}`, { method: "DELETE" });
    await waitFor(
      () => client!.frames.slice(deletionAt),
      (frames) =>
        frames.some((frame) =>
          frame.t === "index.patch" &&
          client!.entry(deleted.id)?.deleted !== undefined
        ) &&
        frames.some((frame) =>
          frame.t === "approvals" &&
          !frame.approvals.enabled.includes(deleted.id)
        ),
    );
    await client.close();
    client = undefined;
    await server.stop();
    server = undefined;
    server = await SidecarTest.start(oc, options);
    client = await connect();
    const afterDeletion = await client.wait((frame) => frame.t === "approvals");
    assert(afterDeletion.t === "approvals");
    assertEquals(
      afterDeletion.approvals.enabled,
      [],
      "Deleted policy stays absent after sidecar restart",
    );
    console.info("U9 no-browser stock evidence", {
      root: root.id,
      child: children[0].id,
      state,
      autoReplies: activity.entries.length,
      allConnectionsClosedDuringAutomaticWork: true,
    });
  } finally {
    await Deno.writeTextFile(
      join(oc.root, "sidecar-process.log"),
      server?.log ?? "",
    );
    await client?.close();
    await server?.stop();
    await proxy.stop();
    await oc.stop();
    await fake.stop();
  }
});
