// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { entityKey, type InboxBaseline } from "@otk/protocol";
import { FakeLlm } from "../support/fake-llm.ts";
import { serve } from "../support/http.ts";
import { nativeKind } from "../support/native.ts";
import { nativeDiscovery } from "../support/native-testing.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { resources, withResources } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

Deno.test("supervision reconciles a missed native finish across OTK restart without hiding another run", () =>
  withResources("native run reconciliation", async () => {
    const fake = new FakeLlm();
    const native = nativeKind === "opencode-v2-server"
      ? await OpencodeV2Test.start(fake)
      : await OpencodeTest.start(fake);
    const target = await native.createSession("Run with lost finish");
    const control = await native.createSession("Still really running");
    const v2 = native instanceof OpencodeV2Test;
    const statusPath = v2 ? "/api/session/active" : "/session/status";
    const eventPath = v2 ? "/api/event" : "/global/event";
    const activity = () =>
      native instanceof OpencodeV2Test
        ? native.api.session.active()
        : native.request<Record<string, unknown>>(statusPath);
    let crossing: (() => Promise<void>) | undefined;
    let discardFinish = false;
    const forwarding = new AbortController();
    const proxy = serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const incoming = new URL(request.url);
        const response = await fetch(
          new URL(incoming.pathname + incoming.search, native.url),
          {
            method: request.method,
            headers: request.headers,
            body: request.body,
            signal: AbortSignal.any([request.signal, forwarding.signal]),
          },
        );
        if (incoming.pathname === statusPath && crossing && response.ok) {
          const text = await response.text();
          if (text.includes(target.nativeID)) {
            const finish = crossing;
            crossing = undefined;
            await finish();
          }
          return new Response(text, {
            status: response.status,
            headers: response.headers,
          });
        }
        if (incoming.pathname !== eventPath || !response.body) return response;
        let buffer = "";
        const events = response.body.pipeThrough(new TextDecoderStream())
          .pipeThrough(
            new TransformStream<string, string>({
              transform(chunk, stream) {
                buffer += chunk;
                let end: number;
                while ((end = buffer.indexOf("\n\n")) !== -1) {
                  const frame = buffer.slice(0, end + 2);
                  buffer = buffer.slice(end + 2);
                  if (
                    discardFinish && frame.includes(target.nativeID) &&
                    /session\.(?:execution\.(?:succeeded|failed|interrupted)|idle)|"type":"idle"/
                      .test(frame)
                  ) continue;
                  stream.enqueue(frame);
                }
              },
            }),
          ).pipeThrough(new TextEncoderStream());
        return new Response(events, {
          status: response.status,
          headers: response.headers,
        });
      },
    );
    resources().defer(
      "retire native proxy forwarding",
      () => forwarding.abort(),
    );
    const url = `http://127.0.0.1:${proxy.addr.port}`;
    const app = await SidecarTest.start({
      root: native.root,
      directory: native.directory,
      db: native.db,
      kind: native.kind,
      url,
      discoveryEnv: await nativeDiscovery(native, url),
    });
    const attach = async () => {
      const client = new WsClient(app.url);
      await client.connect(native.directory);
      client.lease({
        directory: native.directory,
        crumbs: [],
        rows: [target.id, control.id],
      });
      return client;
    };
    const inbox = async (client: WsClient) =>
      (await client.rpc<InboxBaseline>("inbox.get", {})).inbox;
    const state = (inbox: InboxBaseline["inbox"], id: string) =>
      inbox.entities?.[entityKey("session", id)];
    const first = await attach();
    const held = fake.queueHeld({
      forPrompt: "Finish during the next OTK boot",
      chunks: ["Persisted run"],
    });
    await native.prompt(target.id, "Finish during the next OTK boot");
    await waitFor(() => fake.active, (count) => count === 1);
    await waitFor(
      () => inbox(first),
      (value) => state(value, target.id)?.state === "working",
    );
    const heldControl = fake.queueHeld({
      forPrompt: "Stay active through reconciliation",
      chunks: ["Other real work"],
    });
    await native.prompt(control.id, "Stay active through reconciliation");
    await waitFor(() => fake.active, (count) => count === 2);
    await waitFor(
      () => inbox(first),
      (value) => state(value, control.id)?.state === "working",
    );
    await first.close();
    await app.restart(() => {
      // A captured positive inventory is delivered after native settlement.
      // The connection remains up, but this run's terminal edge is lost.
      crossing = async () => {
        discardFinish = true;
        held.release();
        await waitFor(
          activity,
          (rows) => !rows[target.nativeID] && !!rows[control.nativeID],
        );
      };
      return Promise.resolve();
    });
    const client = await attach();
    await waitFor(() => crossing, (pending) => pending === undefined);
    const after = await waitFor(() => inbox(client), (value) => {
      const targetState = state(value, target.id);
      return targetState !== undefined && targetState.state !== "working" &&
        state(value, control.id)?.state === "working";
    }, 15_000);
    assertEquals(state(after, target.id)?.evidence?.nativeRun, undefined);
    assertEquals(state(after, control.id)?.evidence?.nativeRun, true);
    heldControl.release();
  }));

Deno.test("supervision imports pre-OTK native finishes without body demand or native-view acknowledgement", () =>
  withResources("supervision cold native history", async () => {
    const fake = new FakeLlm();
    const native = nativeKind === "opencode-v2-server"
      ? await OpencodeV2Test.start(fake)
      : await OpencodeTest.start(fake);
    const target = await native.createSession("Finished before OTK exists");
    fake.queue({ chunks: ["Completed before OTK"] });
    await native.prompt(target.id, "Finish before the first OTK run");
    if (native instanceof OpencodeV2Test) {
      const raw = await waitFor(
        () => native.api.session.get({ sessionID: target.nativeID }),
        (row) => !!row.time.idle,
      );
      await native.api.session.view({
        sessionID: target.nativeID,
        idle: raw.time.idle!,
      });
    } else {
      await waitFor(
        () => native.request<Record<string, unknown>>("/session/status"),
        (rows) => !rows[target.nativeID],
      );
    }
    const shell = await native.createSession(
      "Shell finished before OTK exists",
    );
    if (native instanceof OpencodeV2Test) {
      await native.nativeApi.session.shell({
        sessionID: shell.nativeID,
        command: "printf historical-shell",
      });
      assertEquals(
        (await native.api.session.get({ sessionID: shell.nativeID })).time.idle,
        undefined,
      );
    } else {
      await native.request(`/session/${shell.id}/shell`, {
        method: "POST",
        body: { agent: "build", command: "printf historical-shell" },
      });
    }
    const app = await SidecarTest.start(native, { digest: { idlems: 60000 } });
    const client = new WsClient(app.url);
    await client.connect();
    const inbox = async () =>
      (await client.rpc<InboxBaseline>("inbox.get", {})).inbox;
    const targetKey = entityKey("session", target.id);
    const shellKey = entityKey("session", shell.id);
    await waitFor(
      inbox,
      (value) => value.summaries?.[native.directory]?.status === "finished",
    );
    // D62/65: row demand publishes the server's entity verdict without a
    // transcript lease (neither of these sessions is selected).
    client.lease({
      directory: native.directory,
      crumbs: [],
      rows: [target.id, shell.id],
    });
    const finished = await waitFor(
      inbox,
      (value) =>
        value.entities?.[targetKey]?.state === "finished" &&
        value.entities?.[shellKey]?.state === "finished",
    );
    const targetState = finished.entities![targetKey];
    const terminal = targetState.terminal;
    assert(terminal && terminal > 0);
    assertEquals(targetState.outcome, "succeeded");
    assertEquals(targetState.counts.unseen, 1);
    assertEquals(finished.entities![shellKey].counts.unseen, 1);
    assertEquals(finished.summaries?.[native.directory]?.status, "finished");
    if (native instanceof OpencodeV2Test) {
      const raw = await native.api.session.get({ sessionID: target.nativeID });
      await native.api.session.view({
        sessionID: target.nativeID,
        idle: raw.time.idle!,
      });
      assert(
        (await native.api.session.get({ sessionID: target.nativeID })).time
          .viewed,
      );
      // Round-trip through OTK after the native mutation. Native viewed is not an
      // OTK acknowledgement, before or after this server's first startup.
      const after = await inbox();
      const entity = after.entities?.[targetKey];
      assertEquals(entity?.state, "finished");
      assertEquals(entity?.counts.unseen, 1);
      assertEquals(entity?.terminal, terminal);
      assertEquals(entity?.outcome, "succeeded");
      assertEquals(entity?.terminalOrigin, "historical");
    }
  }));

Deno.test("supervision failed subagents and parent executions are terminal native history, never working", () =>
  withResources("supervision provider usage limit", async () => {
    const fake = new FakeLlm();
    const v2 = nativeKind === "opencode-v2-server";
    fake.queue({
      tool: {
        name: v2 ? "subagent" : "task",
        input: {
          description: "Usage limit child",
          prompt: "Report the provider limit",
          ...(v2
            ? { agent: "explore", background: true }
            : { subagent_type: "general" }),
        },
      },
    });
    fake.failRemaining("The usage limit has been reached");
    const native = v2
      ? await OpencodeV2Test.start(fake)
      : await OpencodeTest.start(fake);
    const parent = await native.createSession("Parent provider limit");
    const app = await SidecarTest.start(native, { digest: { idlems: 60000 } });
    const client = new WsClient(app.url);
    resources().defer("provider limit socket", () => client.close());
    await client.connect(native.directory);
    await native.prompt(parent.id, "Delegate, then report the result");
    const children = await waitFor(async () => {
      const sessions = await native.listSessions(20);
      return sessions.filter((session) => session.id !== parent.id);
    }, (rows) => rows.length > 0);
    const child = children[0];
    // D81: V2 materializes a background failure receipt; the V1 foreground
    // tool failure does not emit a completed or synthetic result envelope.
    if (native instanceof OpencodeV2Test) {
      await waitFor(
        () => native.api.message.list({ sessionID: parent.nativeID }),
        ({ data }) =>
          data.some((row) =>
            row.type === "synthetic" &&
            row.metadata?.source === "subagent" &&
            row.metadata.childID === child.nativeID &&
            row.metadata.state === "error"
          ),
      );
    }
    const childState = v2 ? "none" : "blocked";
    client.lease({
      directory: native.directory,
      crumbs: [],
      rows: [parent.id, child.id],
    });
    const value = await waitFor(
      async () => (await client.rpc<InboxBaseline>("inbox.get", {})).inbox,
      (inbox) =>
        inbox.entities?.[entityKey("session", parent.id)]?.state ===
          "blocked" &&
        inbox.entities?.[entityKey("session", child.id)]?.state ===
          childState &&
        inbox.entities?.[entityKey("session", child.id)]?.outcome === "failed",
    );
    for (const id of [parent.id, child.id]) {
      const entity = value.entities![entityKey("session", id)];
      assert(entity.terminal && entity.terminal > 0);
      const covered = id === child.id && v2;
      assertEquals(entity.state, covered ? "none" : "blocked");
      assertEquals(
        entity.cause,
        covered ? undefined : id === child.id ? "failedHelper" : "failure",
      );
      assertEquals(entity.counts.working, 0);
      assertEquals(entity.counts.unseen, covered ? 0 : 1);
      assertEquals(entity.outcome, "failed");
    }
    assertEquals(value.summaries?.[native.directory]?.status, "blocked");
  }));

Deno.test({
  name:
    "supervision V2 seeds executions shells and pending inputs, and disconnect retires their freshness",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("supervision V2 independent inventories", async () => {
      const fake = new FakeLlm();
      const held = fake.queueHeld({ chunks: ["Fresh owned execution"] });
      const native = await OpencodeV2Test.start(fake);
      const execution = await native.createSession("Execution inventory");
      const shellOwner = await native.createSession("Shell inventory");
      const input = await native.createSession("Pending input inventory");
      await native.prompt(execution.id, "Remain active before OTK starts");
      const shellRun = native.nativeApi.session.shell({
        sessionID: shellOwner.nativeID,
        command: "sleep 120",
      });
      void shellRun.catch(() => {});
      resources().defer("independent shell cleanup", async () => {
        for (
          const shell of (await native.nativeApi.shell.list({
            location: { directory: native.directory },
          })).data
        ) {
          await native.nativeApi.shell.remove({
            id: shell.id,
            location: { directory: native.directory },
          });
        }
        await shellRun.catch(() => {});
        held.release();
      });
      await waitFor(
        () =>
          native.nativeApi.shell.list({
            location: { directory: native.directory },
          }),
        (rows) => rows.data.length === 1,
      );
      await native.nativeApi.session.form.create({
        sessionID: input.nativeID,
        title: "Pending before OTK",
        fields: [{ key: "ok", type: "boolean", title: "OK" }],
      });
      const app = await SidecarTest.start(native, {
        digest: { idlems: 60000 },
      });
      const client = new WsClient(app.url);
      client.lease({
        directory: native.directory,
        crumbs: [],
        rows: [execution.id, shellOwner.id, input.id],
      });
      await client.connect();
      const states = async () =>
        (await client.rpc<InboxBaseline>("inbox.get", {})).inbox.entities ??
          {};
      const [executionKey, shellKey, inputKey] = [
        execution.id,
        shellOwner.id,
        input.id,
      ].map((id) => entityKey("session", id));
      await waitFor(
        states,
        (rows) =>
          rows[executionKey]?.state === "working" &&
          rows[shellKey]?.state === "working" &&
          rows[inputKey]?.state === "blocked",
      );
      native.proxy.freeze();
      native.proxy.disconnect();
      await waitFor(
        states,
        (rows) =>
          [executionKey, shellKey, inputKey].every((key) =>
            rows[key]?.state === "none"
          ),
      );
      native.proxy.thaw();
      await waitFor(
        states,
        (rows) =>
          rows[executionKey]?.state === "working" &&
          rows[shellKey]?.state === "working" &&
          rows[inputKey]?.state === "blocked",
      );
    }),
});
