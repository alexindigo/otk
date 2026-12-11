// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { createIndex } from "@otk/client";
import type { Harness, HarnessSink } from "@otk/harness";
import type {
  AssistantMessage,
  IndexMetadata,
  MessagePage,
  ServerFrame,
  SessionMetadata,
} from "@otk/protocol";
import {
  DurableStore,
  Finishes,
  HeldTranscripts,
  Prefs,
  processStorage,
  requestReadProjections,
} from "@otk/store";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import { HeldTranscriptWindow } from "../../../core/features/held-transcripts.ts";
import { prefsOptions, register } from "../../../core/features/prefs.ts";
import { rawHeldPage } from "../../../core/held-transcript-input.ts";
import { claimProvenSession } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { startCore, startInstance } from "../../../core/service.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { bindWorkerHistory } from "../../../core/storage/history-runtime.ts";
import {
  workerHeldWindow,
  workerSessionDirectory,
} from "../../../core/storage/held-transcript-runtime.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "../../../core/storage/ownership-runtime.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { OpencodeV1Adapter } from "@otk/harness-opencode-v1";
import { OpencodeV2ServerAdapter } from "@otk/harness-opencode-v2-server";
import { cfg, fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { testPublication } from "../../support/transcript-publication.ts";
import { coreBackendFixture } from "../../support/core-backend.ts";
import { WsClient } from "../../support/ws-client.ts";

async function bounded<T>(work: Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(5000);
  const timeout = Promise.withResolvers<never>();
  const failed = () =>
    timeout.reject(
      new Error("Held publication fixture did not reach its gate"),
    );
  signal.addEventListener("abort", failed);
  try {
    return await Promise.race([work, timeout.promise]);
  } finally {
    signal.removeEventListener("abort", failed);
  }
}

function gate() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    reached,
    release,
    async hold() {
      reached.resolve();
      await release.promise;
    },
  };
}

async function storage(root: string) {
  return await openApplicationDurableStore({
    statePath: root,
    busyms: 0,
    reads: (q) => ({
      held: new HeldTranscripts(q),
      ownership: sessionOwnershipReads(q),
      finishes: new Finishes(q),
      prefs: new Prefs(q, prefsOptions),
      requests: requestReadProjections(q),
    }),
  });
}

function message(sessionID: string): AssistantMessage {
  return {
    id: "native-message",
    sessionID,
    role: "assistant",
    agent: "fixture",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, lastOutput: 1 },
    cost: 0,
    interrupted: false,
    parts: [],
  };
}

test("a legacy restore patch cannot precede the durable transcript reopen", async function restoreAfterDirectoryAck() {
  const f = await coreBackendFixture(await fixture());
  const id = f.session.id;
  const socket = new WsClient(f.url);
  await socket.connect(f.session.directory, id);
  const params = { sessionID: id, readOutcome: true };
  const initial = await socket.rpc<MessagePage>("session.messages", params);
  assertEquals(initial.items.map(({ id }) => id), ["message"]);
  const restore = gate();
  const deleted = Promise.withResolvers<void>();
  const execute = DurableStore.prototype.execute;
  DurableStore.prototype.execute = new Proxy(execute, {
    apply(target, writer, args) {
      const [command] = args;
      if (
        command.name !== "heldTranscript.lifetime" ||
        command.input.session.sessionID !== id
      ) return Reflect.apply(target, writer, args);
      if (command.input.deleted) {
        return Reflect.apply(target, writer, args).then((ack: unknown) => {
          deleted.resolve();
          return ack;
        });
      }
      return restore.hold().then(() => Reflect.apply(target, writer, args));
    },
  });
  const isRestore = (frame: ServerFrame) =>
    frame.t === "index.patch" &&
    frame.ops.some((op) =>
      op.op === "digest" && op.id === id && op.deleted === null &&
      op.revision === 2
    );
  try {
    const deletion = f.app.index.applyDigest({
      id,
      revision: 1,
      summary: { state: "digesting", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 1, how: "provider" },
    });
    assert(deletion instanceof Promise);
    assertEquals(await deletion, true);
    await deleted.promise;
    const patch = Promise.withResolvers<void>();
    const listener = (data: { toString(): string }) => {
      if (isRestore(JSON.parse(data.toString()))) patch.resolve();
    };
    socket.ws.on("message", listener);
    try {
      f.app.index.applyDigest({
        id,
        revision: 2,
        summary: { state: "ready", revision: 2 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      });
      await restore.reached.promise;
      // The following same-socket response fences already published frames.
      // If the live patch escaped, make the same one read as the browser.
      await socket.rpc("prefs.get", {});
      if (!socket.frames.some(isRestore)) restore.release.resolve();
      await patch.promise;
      const page = await socket.rpc<MessagePage>("session.messages", params);
      assertEquals(page.items.map(({ id }) => id), ["message"]);
      assertEquals(socket.frames.filter(isRestore).length, 1);
      assert(!f.app.index.getMetadata(id)?.deleted);
    } finally {
      socket.ws.off("message", listener);
    }
  } finally {
    restore.release.resolve();
    DurableStore.prototype.execute = execute;
    await socket.close();
    await f.app.stop();
  }
});

function indexPhase(entry: Pick<IndexMetadata, "deleted"> | undefined) {
  if (!entry) return "absent";
  return entry.deleted ? "tombstone" : "live";
}

test("index lifetime notifies native restore when the digest was queued behind deletion", async function notifyQueuedRestore() {
  const config = cfg();
  const index = new IndexStore();
  const id = "queued-restore";
  index.upsert({
    id,
    directory: "/project",
    projectID: "project",
    title: "queued restore",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const deletion = Promise.withResolvers<() => boolean>();
  const restore = Promise.withResolvers<() => boolean>();
  const restoring = Promise.withResolvers<void>();
  const unbind = index.bindLifetimeAdmission({
    current: () => true,
    admit({ kind, before }) {
      if (kind === "deleted") return deletion.promise;
      if (kind === "digest-live" && before?.deleted) {
        restoring.resolve();
        return restore.promise;
      }
      return true;
    },
    track() {},
  });
  const native: [boolean, string][] = [];
  const digest = new InstanceDigest({ id: "host", digestStatePath: "." }, {
    provider: "opencode-v2-server",
    native: {
      serviceFile: "unused.json",
      db: "unused.db",
      requestms: 100,
      attachments: config.attachments,
    },
    policy: config.digest,
    deletionChanged(key, deleted) {
      native.push([deleted, indexPhase(index.getMetadata(key))]);
    },
  }, () => {});
  digest.bindIndex(index);
  const pending: Promise<void>[] = [];
  function deliver(revision: number, deleted: boolean) {
    digest.bridge.options.publish(
      {
        sessionID: id,
        revision,
        delta: {
          summary: { state: "ready", revision },
          turns: { upsert: {}, remove: [] },
          deleted: deleted ? { at: 2, how: "provider" } : null,
        },
      },
      () => true,
      (work) => pending.push(work),
    );
  }
  try {
    deliver(1, true);
    deliver(2, false);
    assertEquals(native, []);
    assertEquals(indexPhase(index.getMetadata(id)), "live");
    deletion.resolve(() => true);
    await bounded(restoring.promise);
    assertEquals(native, [[true, "tombstone"]]);
    restore.resolve(() => true);
    await bounded(Promise.all(pending));
    assertEquals(native, [[true, "tombstone"], [false, "live"]]);
  } finally {
    unbind();
    deletion.resolve(() => false);
    restore.resolve(() => false);
    await Promise.allSettled(pending);
  }
});

test("index lifetime orders only the affected identity and drops retired evidence", async function keepLifetimeTailsKeyed() {
  const index = new IndexStore();
  const row: SessionMetadata = {
    id: "held",
    directory: "/project",
    projectID: "project",
    title: "original",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  index.upsert(row);
  const ack = Promise.withResolvers<() => boolean>();
  const admissions: string[] = [];
  const unbind = index.bindLifetimeAdmission({
    current: () => true,
    admit({ id, kind }) {
      admissions.push(`${id}:${kind}`);
      return kind === "deleted" ? ack.promise : true;
    },
    track() {},
  });
  let current = true;
  const deleted = index.publishDigest({
    id: row.id,
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: { at: 2, how: "provider" },
  }, () => current);
  const same = index.upsert({ ...row, title: "later" });
  try {
    assert(deleted instanceof Promise);
    assert(same instanceof Promise);
    assertEquals(index.upsert({ ...row, id: "unrelated" }), undefined);
    assertEquals(indexPhase(index.getMetadata("unrelated")), "live");
    assertEquals(index.getMetadata(row.id)?.title, "original");
    assertEquals(admissions, ["held:deleted", "unrelated:metadata"]);
    current = false;
    ack.resolve(() => true);
    assertEquals(await bounded(deleted), false);
    await bounded(same);
    assertEquals(indexPhase(index.getMetadata(row.id)), "live");
    assertEquals(index.getMetadata(row.id)?.title, "later");
    assertEquals(admissions, [
      "held:deleted",
      "unrelated:metadata",
      "held:metadata",
    ]);
  } finally {
    unbind();
    ack.resolve(() => false);
    await Promise.allSettled([deleted, same]);
  }
});

for (
  const change of [
    "digest delete",
    "sink indexRemove",
    "metadata reopen",
  ] as const
) {
  test(`index lifetime waits for the Directory acknowledgement (${change})`, async function acknowledgeIndexLifetime() {
    const config = cfg();
    config.server.port = 0;
    config.state.path = await fixture();
    const index = new IndexStore();
    const store = await storage(config.state.path);
    const ownership = workerOwnership(store, () => {});
    const lifetime = gate();
    const reopening = change === "metadata reopen";
    const id = "lifetime-session";
    let sink: HarnessSink | undefined;
    const unexpected = (): never => {
      throw new Error("Unexpected native read");
    };
    const harness: Harness = {
      capabilities: {},
      core: {
        kind: "arbitrary",
        version: "fixture",
        start(port) {
          sink = port;
          port.connection("connected");
          port.bootstrapComplete();
          return Promise.resolve();
        },
        async stop() {},
        subscriptions() {},
        identities: unexpected,
        getSession: unexpected,
        listSessions: unexpected,
        listChildren: unexpected,
        listMessages: unexpected,
        createSession: unexpected,
      },
    };
    const instances = InstanceRegistry.standalone(harness);
    const key = { instanceID: instances.default.descriptor.id, sessionID: id };
    const held = new HeldTranscriptWindow(
      store.read.held,
      workerHeldWindow({
        async execute(command, lane) {
          if (
            command.name === "heldTranscript.lifetime" &&
            command.input.session.instanceID === key.instanceID &&
            command.input.session.sessionID === key.sessionID &&
            command.input.deleted === !reopening
          ) await lifetime.hold();
          return await store.execute(command, lane);
        },
      }),
    );
    const rpc = new RpcRegistry(harness, undefined);
    register(rpc, harness, store.read.prefs);
    const app = await startCore({
      cfg: config,
      staticRoot: config.state.path,
      prefs: store.read.prefs,
      rpc,
      index,
      instances,
      heldTranscripts: held,
      directoryWrites: workerSessionDirectory(store),
      durable: {
        ownership,
        availability: processStorage,
        receipts: new DurableStorageRequests(
          new DurableRequestRepository(store),
        ),
        close: () => store.close(),
      },
    });
    let publication: Promise<void> | undefined;
    let unlisten: (() => void) | undefined;
    try {
      assert(sink?.index?.publishDigest && sink.joinPublication);
      const joinPublication = sink.joinPublication.bind(sink);
      const row: SessionMetadata = {
        id,
        directory: "/project",
        projectID: "project",
        title: "Session lifetime",
        timeCreated: 1,
        timeUpdated: 1,
        archived: false,
        status: "idle",
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      };
      const admission = ownership.scope(instances.default.publication());
      assert(await claimProvenSession(admission, id));
      assertEquals(ownership.get(id), key.instanceID);
      const before = reopening
        ? { state: "missing", generation: 1 }
        : { state: "live", generation: 0 };
      const beforePhase = reopening ? "absent" : "live";
      if (reopening) {
        // Native absence, not a digest tombstone or an index eviction.
        const missing = await store.execute({
          name: "sessionDirectory.missing",
          input: key,
        });
        assertEquals(missing.value, before);
      } else {
        sink.indexUpsert(row);
        await bounded(joinPublication(() => true));
      }
      assertEquals(held.directory.verdict(key), before);
      assertEquals(indexPhase(index.getMetadata(id)), beforePhase);
      const client = createIndex();
      assert(client.receive("test", index.snapshot()));
      assertEquals(indexPhase(client.get("test", id)), beforePhase);
      const earlyFrames: string[] = [];
      const rejectedFrames: ServerFrame[] = [];
      unlisten = index.listen(function consumeLifetimeFrame(frame) {
        if (frame.t !== "index.patch" && frame.t !== "index.snapshot") return;
        if (held.directory.verdict(key).generation === before.generation) {
          earlyFrames.push(frame.t);
        }
        if (!client.receive("test", frame)) rejectedFrames.push(frame);
      });

      if (change === "digest delete") {
        const accepted = sink.index.publishDigest({
          id,
          revision: 1,
          summary: { state: "ready", revision: 1 },
          turns: { upsert: {}, remove: [] },
          deleted: { at: 2, how: "provider" },
        }, () => true);
        publication = Promise.resolve(accepted).then(
          async function joinDigestLifetime(accepted) {
            // The RED implementation returns synchronous acceptance, while
            // the service observer still owns an outstanding writer promise.
            await joinPublication(() => true);
            assertEquals(accepted, true);
          },
        );
      } else {
        if (change === "sink indexRemove") sink.indexRemove(id);
        else sink.indexUpsert(row);
        publication = joinPublication(() => true);
      }
      void publication.catch(() => {});
      await bounded(lifetime.reached.promise);
      const whileHeld = {
        directory: held.directory.verdict(key),
        owner: indexPhase(index.getMetadata(id)),
        snapshot: indexPhase(
          index.snapshot().entries.find((row) => row.id === id),
        ),
        client: indexPhase(client.get("test", id)),
      };

      // Check the first read after the producer joins, even on the RED pin.
      lifetime.release.resolve();
      await bounded(publication);
      index.flush();
      const afterPhase = reopening
        ? "live"
        : change === "digest delete"
        ? "tombstone"
        : "absent";
      assertEquals(held.directory.verdict(key), {
        state: reopening ? "live" : "deleted",
        generation: before.generation + 1,
      });
      assertEquals(indexPhase(index.getMetadata(id)), afterPhase);
      assertEquals(indexPhase(client.get("test", id)), afterPhase);
      assertEquals(ownership.get(id), key.instanceID);
      assertEquals(rejectedFrames, []);
      assertEquals(
        { ...whileHeld, earlyFrames },
        {
          directory: before,
          owner: beforePhase,
          snapshot: beforePhase,
          client: beforePhase,
          earlyFrames: [],
        },
        "No lifetime change may be readable or emitted before the writer acknowledges it",
      );
    } finally {
      lifetime.release.resolve();
      try {
        await publication;
      } finally {
        unlisten?.();
        await app.stop();
      }
    }
  });
}

test("standalone sync callbacks join first witnesses and held delete/reopen in source order", async function acknowledgeStandalonePublication() {
  const config = cfg();
  config.server.port = 0;
  config.state.path = await fixture();
  const store = await storage(config.state.path);
  const index = new IndexStore();
  const ownerGate = gate(), heldGate = gate();
  const ownership = workerOwnership(store, () => {});
  bindWorkerHistory(
    index,
    {
      async execute(command, lane) {
        if (
          command.name === "startupHistory" &&
          command.input.rows.some(({ id }) => id === "first")
        ) {
          await ownerGate.hold();
        }
        return await store.execute(command, lane);
      },
    },
    ownership,
    store.read.finishes,
  );
  const held = new HeldTranscriptWindow(
    store.read.held,
    workerHeldWindow({
      async execute(command, lane) {
        if (
          command.name === "heldTranscript.lifetime" && command.input.deleted
        ) await heldGate.hold();
        return await store.execute(command, lane);
      },
    }),
  );
  const entry: SessionMetadata = {
    id: "first",
    parentID: "parent",
    directory: "/project",
    projectID: "project",
    title: "first",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "busy",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const key = { instanceID: "standalone", sessionID: entry.id };
  const opLog: string[] = [];
  const unexpected = (): never => {
    throw new Error("Unexpected native call");
  };
  const harness: Harness = {
    capabilities: {},
    core: {
      kind: "arbitrary",
      version: "fixture",
      start(sink: HarnessSink) {
        sink.indexUpsert(entry);
        sink.content(entry.id, {
          op: "message.upsert",
          message: message(entry.id),
        });
        sink.indexRemove(entry.id);
        sink.indexUpsert({ ...entry, title: "reopened" });
        sink.content(entry.id, {
          op: "message.upsert",
          message: message(entry.id),
        });
        sink.content("body-first", {
          op: "message.upsert",
          message: message("body-first"),
        });
        sink.connection("connected");
        sink.bootstrapComplete();
        return Promise.resolve();
      },
      async stop() {},
      subscriptions() {},
      identities: unexpected,
      getSession: unexpected,
      listSessions: unexpected,
      listChildren: unexpected,
      listMessages: unexpected,
      createSession: unexpected,
    },
  };
  const rpc = new RpcRegistry(harness, undefined);
  register(rpc, harness, store.read.prefs);
  const start = startCore({
    cfg: config,
    staticRoot: config.state.path,
    prefs: store.read.prefs,
    rpc,
    index,
    instances: InstanceRegistry.standalone(harness),
    heldTranscripts: held,
    directoryWrites: workerSessionDirectory(store),
    durable: {
      ownership,
      availability: processStorage,
      receipts: new DurableStorageRequests(new DurableRequestRepository(store)),
      close: () => store.close(),
    },
    sources: [{
      listen: () => () => {},
      content(id) {
        opLog.push(
          `${id}:${held.directory.generation({ ...key, sessionID: id })}`,
        );
      },
    }],
    phase(value) {
      if (value === "native-ready") opLog.push(value);
    },
  });
  void start.catch(() => {});
  try {
    await bounded(ownerGate.reached.promise);
    assertEquals(index.getMetadata(entry.id), undefined);
    assertEquals(opLog, []);
    ownerGate.release.resolve();
    await bounded(heldGate.reached.promise);
    assertEquals(opLog, ["first:0"]);
    assertEquals(held.messages(key), [message(entry.id)]);
    heldGate.release.resolve();
    const app = await bounded(start);
    assertEquals(ownership.get("parent"), key.instanceID);
    assertEquals(ownership.get("body-first"), key.instanceID);
    assertEquals(app.index.getMetadata(entry.id)?.title, "reopened");
    assertEquals(held.messages(key), [message(entry.id)]);
    assertEquals(opLog, ["first:0", "first:2", "body-first:0", "native-ready"]);
    await held.newest(
      key,
      rawHeldPage({
        items: [{ ...message(entry.id), id: "stale" }],
        older: null,
      }),
      0,
    );
    assertEquals(held.messages(key), [message(entry.id)]);
  } finally {
    ownerGate.release.resolve();
    heldGate.release.resolve();
    const app = await start.catch(() => undefined);
    if (app) await app.stop();
  }
});

for (const retire of ["none", "instance", "native"] as const) {
  test(`V1 replay joins held writes (${retire} retirement)`, async function joinV1ReplayRetention() {
    const root = await fixture();
    const config = cfg();
    config.harness.db = join(root, "native.db");
    const index = new IndexStore();
    const store = await storage(root);
    const ownership = workerOwnership(store, () => {});
    bindWorkerHistory(index, store, ownership, store.read.finishes);
    const heldGate = gate();
    const held = new HeldTranscriptWindow(
      store.read.held,
      workerHeldWindow({
        async execute(command, lane) {
          if (command.name === "heldTranscript.content") await heldGate.hold();
          return await store.execute(command, lane);
        },
      }),
    );
    const publication = testPublication(config.messages);
    let closeNative: (() => void) | undefined;
    let streams = 0;
    const reconnecting = Promise.withResolvers<void>();
    const event = (type: string, properties = {}) =>
      `data: ${
        JSON.stringify({ directory: "/project", payload: { type, properties } })
      }\n\n`;
    const adapter = new OpencodeV1Adapter(
      config,
      publication,
      (input, options) => {
        const path = new URL(String(input)).pathname;
        if (path === "/global/health") {
          return Promise.resolve(Response.json({ version: "1.19.3" }));
        }
        if (path === "/global/event") {
          streams++;
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  options?.signal?.addEventListener("abort", () => {
                    try {
                      controller.close();
                    } catch { /* already closed */ }
                  }, { once: true });
                  if (streams !== 1) return;
                  closeNative = () => controller.close();
                  controller.enqueue(
                    new TextEncoder().encode(
                      event("server.connected") + event("message.removed", {
                        sessionID: "held",
                        messageID: "native-message",
                      }),
                    ),
                  );
                },
              }),
            ),
          );
        }
        return Promise.resolve(
          Response.json(path === "/session/status" ? {} : []),
        );
      },
    );
    const instance = InstanceRegistry.standalone(adapter, publication).default;
    const key = { instanceID: instance.descriptor.id, sessionID: "opcv1-held" };
    const ready = Promise.withResolvers<void>();
    let readyCalls = 0;
    let stopped: Promise<void> | undefined;
    try {
      await held.newest(
        key,
        rawHeldPage({ items: [message(key.sessionID)], older: null }),
        0,
      );
      await startInstance(
        instance,
        index,
        ownership,
        {
          broadcast() {},
          content() {},
          publishHarness() {},
          transcriptInvalidated() {},
          connection() {},
          instanceConnection(_id, state) {
            if (state === "connected") {
              readyCalls++;
              ready.resolve();
            }
            if (state === "reconnecting") reconnecting.resolve();
          },
        },
        [],
        false,
        undefined,
        undefined,
        held,
      );
      await bounded(heldGate.reached.promise);
      assertEquals(readyCalls, 0);
      assertEquals(held.messages(key), [message(key.sessionID)]);
      if (retire === "instance") stopped = instance.stop();
      if (retire === "native") closeNative!();
      heldGate.release.resolve();
      if (retire === "instance") await stopped;
      else if (retire === "native") {
        await bounded(reconnecting.promise);
        assertEquals(instance.publication().active(), true);
      } else await bounded(ready.promise);
      assertEquals(readyCalls, retire === "none" ? 1 : 0);
      assertEquals(held.messages(key), []);
    } finally {
      heldGate.release.resolve();
      await instance.stop();
      await store.close();
    }
  });
}

test("V2 replay joins a held repair before native-ready", async function joinV2ReplayRetention() {
  const root = await fixture(), config = cfg(), index = new IndexStore();
  const store = await storage(root);
  const ownership = workerOwnership(store, () => {});
  bindWorkerHistory(index, store, ownership, store.read.finishes);
  const heldGate = gate();
  const held = new HeldTranscriptWindow(
    store.read.held,
    workerHeldWindow({
      async execute(command, lane) {
        if (command.name === "heldTranscript.invalidate") await heldGate.hold();
        return await store.execute(command, lane);
      },
    }),
  );
  const event = (type: string, data: Record<string, unknown>) =>
    `data: ${JSON.stringify({ type, data })}\n\n`;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({
          version: "2.2.6",
          pid: 42,
        });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                event("server.connected", {}) +
                  event("session.message.content.updated", {
                    sessionID: "ses_held",
                    messageID: "native-message",
                  }),
              ));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = join(root, "service.json");
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const publication = testPublication(config.messages);
  const adapter = new OpencodeV2ServerAdapter(
    { serviceFile, harness: config.harness, messages: config.messages },
    publication,
  );
  const instance = InstanceRegistry.standalone(adapter, publication).default;
  const key = {
    instanceID: instance.descriptor.id,
    sessionID: "opcv2-ses_held",
  };
  let ready = false;
  try {
    await held.newest(
      key,
      rawHeldPage({ items: [message(key.sessionID)], older: null }),
      0,
    );
    const start = startInstance(
      instance,
      index,
      ownership,
      {
        broadcast() {},
        content() {},
        publishHarness() {},
        transcriptInvalidated() {},
        connection() {},
        instanceConnection(_id, state) {
          if (state === "connected") ready = true;
        },
      },
      [],
      false,
      undefined,
      undefined,
      held,
    );
    void start.catch(() => {});
    await bounded(heldGate.reached.promise);
    assertEquals(ready, false);
    assertEquals(held.messages(key), [message(key.sessionID)]);
    heldGate.release.resolve();
    await bounded(start);
    assertEquals(ready, true);
    assertEquals(held.messages(key), []);
  } finally {
    heldGate.release.resolve();
    await instance.stop();
    await server.shutdown();
    await store.close();
  }
});
