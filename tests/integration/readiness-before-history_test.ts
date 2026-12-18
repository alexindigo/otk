// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { ProviderReadKinds, ProviderReadOptions } from "@otk/harness";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import type { StorageReconcileState } from "@otk/protocol";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { startupPhases } from "../../core/startup-phases.ts";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

test("native ready serves Send, an approval and two historical sessions while history is held", async () => {
  const fake = new FakeLlm();
  const native = await selectedNative(fake);
  await useNativeDiscovery(native);
  const selected = await native.createSession("Historical selected session");
  const cached = await native.createSession("Historical cached session");
  const send = await native.createSession("Interactive Send");
  const approval = await native.createSession("Pending automatic approval");
  for (const { id } of [selected, cached]) {
    fake.queue({ chunks: [`Historical answer ${id}`] });
    void Promise.resolve(native.prompt(id, `Seed history ${id}`)).catch(
      () => {},
    );
    await waitFor(
      () => native.readMessages(id),
      (rows) => JSON.stringify(rows).includes(`Historical answer ${id}`),
    );
  }
  fake.queue({
    tool: {
      name: "bash",
      input: { command: "printf n-approved", description: "Readiness probe" },
    },
  }, { chunks: ["Approved before history"] });
  const pendingPrompt = native.prompt(approval.id, "Request permission");
  void pendingPrompt.catch(() => {});
  await waitFor(
    () => native.listPermissions(approval.id),
    (rows) => rows.length === 1,
  );

  const settings = cfg();
  settings.harness = {
    ...settings.harness,
    type: native.kind,
    url: native.url,
    db: native.db,
  };
  settings.auth.type = "none";
  settings.state.path = join(native.root, "ready");
  const db = new OtkDb(settings.state.path, [permissionMigrations], {
    busyms: 5000,
  });
  try {
    new PermissionStore(db).setAuto(approval.id, true);
  } finally {
    db.close();
  }
  const port = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  settings.server.port = port.addr.port;
  port.close();
  const startedHistory = Promise.withResolvers<void>();
  const releaseHistory = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const phases: string[] = [];
  const log: string[] = [];
  const read = DigestBridge.prototype.read;
  DigestBridge.prototype.read = async function readWithHistoryHeld<
    K extends keyof ProviderReadKinds,
  >(
    kind: K,
    input: ProviderReadKinds[K]["input"],
    options: ProviderReadOptions,
  ): Promise<ProviderReadKinds[K]["result"]> {
    if (kind === "supervision.terminals") {
      startedHistory.resolve();
      await releaseHistory.promise;
    }
    return await read.call(
      this,
      kind,
      input,
      options,
    ) as ProviderReadKinds[K]["result"];
  };
  const mark = startupPhases((_, name, data) =>
    log.push(`${name} ${JSON.stringify(data)}`)
  );
  const app = start(settings, undefined, undefined, () => {}, (phase) => {
    mark(phase);
    phases.push(phase);
    if (phase === "history-complete") complete.resolve();
  });
  const probes = [selected, cached].map(({ id }) => ({
    kind: "session",
    sessionID: id,
  }));
  let socket: WsClient | undefined;
  try {
    await startedHistory.promise;
    assert(phases.includes("native-ready"));
    assert(!phases.includes("history-complete"));
    const client = socket = new WsClient(
      `http://127.0.0.1:${settings.server.port}`,
    );
    await client.connect(native.directory, selected.id);
    const reconcile = () =>
      client.rpc<StorageReconcileState[]>("storage.reconcile", { probes });
    assertEquals(await reconcile(), [{ state: "unconfirmed" }, {
      state: "unconfirmed",
    }]);
    await waitFor(
      () => native.listPermissions(approval.id),
      (rows) => !rows.length,
    );
    await waitFor(
      () => native.readMessages(approval.id),
      (rows) => JSON.stringify(rows).includes("Approved before history"),
    );
    fake.queue({ chunks: ["Sent before history"] });
    await client.rpc("session.prompt", {
      sessionID: send.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Send while history is held" }],
    });
    await waitFor(
      () => native.readMessages(send.id),
      (rows) => JSON.stringify(rows).includes("Sent before history"),
    );
    for (const { id } of [selected, cached]) {
      const result = await client.rpc("session.messages", { sessionID: id });
      assert(JSON.stringify(result).includes(`Historical answer ${id}`));
    }
    assert(!phases.includes("history-complete"));
    releaseHistory.resolve();
    await complete.promise;
    assertEquals(await reconcile(), [{ state: "current" }, {
      state: "current",
    }]);
    const milestones = log.filter((line) =>
      /"phase":"(?:native-ready|history-complete)"/.test(line)
    );
    assertEquals(milestones.length, 2);
    assert(milestones[0].includes("native-ready"));
    assert(milestones[1].includes("history-complete"));
    console.info(native.kind, milestones.join("\n"));
  } finally {
    releaseHistory.resolve();
    DigestBridge.prototype.read = read;
    await socket?.close();
    await (await app).stop();
  }
});
