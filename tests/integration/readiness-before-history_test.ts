// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import type { ReportPort, SessionID } from "@otk/contract";
import { OperationFailure, type StorageReconcileState } from "@otk/protocol";
import { DigestBridge } from "../../core/digest/bridge.ts";
import {
  InstanceRegistry,
  prefsOptions,
  registerSessions,
  type RequestCoordinator,
  RpcRegistry,
  startCore,
} from "../../core/mod.ts";
import { hostContractAdapter } from "../../core/reports/host.ts";
import { startupPhases } from "../../core/startup-phases.ts";
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

test("the same parked transcript read returns at the readable edge before start settles", async () => {
  const root = await resources().tempDir("readable-edge-");
  const settings = cfg();
  settings.auth.type = "none";
  const port = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  settings.server.port = port.addr.port;
  port.close();
  const id = "tstv1-read-before-start" as SessionID;
  const entered = Promise.withResolvers<ReportPort>();
  const release = Promise.withResolvers<void>();
  const reads: unknown[] = [];
  let readable = false;
  const session = {
    id,
    workspace: { kind: "directory", path: root } as const,
  };
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        async start() {
          const { stream } = report.open({});
          report.sessions({ stream, upsert: [session] });
          entered.resolve(report);
          await release.promise;
          return {};
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list(input) {
            reads.push(Reflect.get(input, "priority"));
            if (!readable) {
              throw new OperationFailure(
                "unavailable",
                "native.unavailable",
                undefined,
              );
            }
            return Promise.resolve({
              items: [{
                id: "readable-body",
                role: "user",
                time: { created: 1 },
                parts: [],
              }],
              page: { session },
            });
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: Date.now, diagnostic: () => {} },
  });
  const instances = InstanceRegistry.standalone(harness);
  const db = new OtkDb(root, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const rpc = new RpcRegistry(harness, db);
  registerSessions(rpc, harness);
  let coordinator: RequestCoordinator | undefined;
  const readyEffects: string[] = [];
  const service = startCore({
    cfg: settings,
    instances,
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc,
    staticRoot: root,
    bindRequestEffects: (owner) => coordinator = owner,
    wakeRequestEffects: (id) => readyEffects.push(id),
  });
  let socket: WsClient | undefined;
  try {
    const report = await entered.promise;
    const client = socket = new WsClient(
      `http://127.0.0.1:${settings.server.port}`,
    );
    await client.connect(root, id);
    const parked = client.rpc("session.messages", { sessionID: id });
    void parked.catch(() => {});
    const waiting = await client.wait((frame) =>
      frame.t === "request.progress" &&
      frame.progress.code === "backend-unavailable"
    );
    assert(waiting.t === "request.progress");
    assert(coordinator);
    await coordinator.idle();
    assertEquals(reads.length, 1);
    readable = true;
    report.status({ state: "connected" });
    await coordinator.idle();
    assertEquals(
      reads.length,
      2,
      "the readable edge replays the parked intent",
    );
    assertEquals(instances.default.status, "starting");
    assertEquals(instances.default.nativeReady, false);
    assertEquals(readyEffects, []);
    assertEquals(reads, ["foreground", "foreground"]);
    assert(JSON.stringify(await parked).includes("readable-body"));
    assert(
      client.frames.some((frame) =>
        frame.t === "request.result" && frame.ref.key === waiting.ref.key &&
        frame.outcome.ok
      ),
    );
  } finally {
    await socket?.close();
    release.resolve();
    await (await service).stop();
  }
});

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
    await db.close();
  }
  const port = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  settings.server.port = port.addr.port;
  port.close();
  const startedHistory = Promise.withResolvers<void>();
  const releaseHistory = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const phases: string[] = [];
  const log: string[] = [];
  const readerStatus = DigestBridge.prototype.readerStatus;
  DigestBridge.prototype.readerStatus = function readerStatusWithHistoryHeld(
    ready: boolean,
    replace?: boolean,
  ): void {
    if (ready) {
      startedHistory.resolve();
      void releaseHistory.promise.then(() => {
        readerStatus.call(this, ready, replace);
      });
      return;
    }
    readerStatus.call(this, ready, replace);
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
    DigestBridge.prototype.readerStatus = readerStatus;
    await socket?.close();
    await (await app).stop();
  }
});
