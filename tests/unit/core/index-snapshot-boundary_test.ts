// SPDX-License-Identifier: LGPL-3.0-only
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { assert, assertEquals } from "@std/assert";
import { createIndex, InboxReceiver } from "@otk/client";
import type { Harness } from "@otk/harness";
import {
  canonicalRequest,
  INBOX_PACKET_BYTES,
  isInboxBulk,
  parseHydrationCheck,
  PROTOCOL_VERSION,
  requestFingerprint,
  type RequestRef,
  type RpcResult,
  type ServerFrame,
  type SessionMetadata,
  transcriptPosition,
} from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import { requestServices } from "../../support/core-request-services.ts";
import {
  hydrationGroupKey,
  type HydrationRecord,
  InboxHydration,
} from "../../../core/features/inbox-hydration.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import type {
  ConnectionRequests,
  FrameSource,
} from "../../../core/ws/connections.ts";
import {
  Connections,
  IndexStore,
  prefsOptions,
  registerSessions,
  RpcRegistry,
} from "../../../core/mod.ts";
import { bounded, test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

const metadata: SessionMetadata = {
  id: "tstv1-one",
  projectID: "p",
  directory: "/p",
  title: "Baseline",
  timeCreated: 1,
  timeUpdated: 2,
  archived: false,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
};

type MetadataReader = Pick<
  Harness["core"],
  "metadataCoverage" | "listSessionMetadata"
>;

async function connectionFixture(
  sources: readonly FrameSource[] = [],
  transport: Partial<ConnectionRequests> = {},
  coverage: MetadataReader = {},
) {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      ...coverage,
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("Not requested")),
      createSession: () => Promise.reject(new Error("Not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const index = new IndexStore();
  const rpc = new RpcRegistry(backend, db),
    requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    index,
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, ...transport, server: { build: "test", instance: "test" } },
    sources,
  );
  return {
    index,
    connections,
    rpc,
    ...attachPeer(connections),
    attach: () => attachPeer(connections),
    async close() {
      connections.close();
      await requests.coordinator.stop();
      db.close();
    },
  };
}

function attachPeer(connections: Connections) {
  const frames: ServerFrame[] = [];
  let changed = Promise.withResolvers<void>();
  const closes: number[] = [];
  let buffered = 0, deliverClose = true;
  let bulkTurn: (() => void) | undefined;
  const socket = {
    readyState: WebSocket.OPEN,
    get bufferedAmount() {
      bulkTurn?.();
      bulkTurn = undefined;
      return buffered;
    },
    send(value: string) {
      const frame: ServerFrame = JSON.parse(value);
      frames.push(frame);
      changed.resolve();
      changed = Promise.withResolvers<void>();
      if (
        (frame.t === "index.snapshot" || frame.t === "index.patch") &&
        frame.epoch !== undefined
      ) {
        queueMicrotask(() =>
          void socket.onmessage!.call(
            socket,
            new MessageEvent("message", {
              data: JSON.stringify({
                t: "index.applied",
                epoch: frame.epoch,
                rev: frame.rev,
              }),
            }),
          )
        );
      }
    },
    close(code: number) {
      closes.push(code);
      if (deliverClose) {
        socket.onclose?.call(socket, new CloseEvent("close", { code }));
      }
    },
    onmessage: null,
  } as unknown as WebSocket;
  connections.accept(socket);
  const client = createIndex();
  let cursor = 0;
  return {
    frames,
    closes,
    disconnect() {
      socket.close(1000);
    },
    buffered(value: number) {
      buffered = value;
    },
    bulkTurn(value: number) {
      buffered = value;
      const turn = Promise.withResolvers<void>();
      bulkTurn = turn.resolve;
      return bounded("socket bulk turn", turn.promise);
    },
    holdCloseEvent() {
      deliverClose = false;
    },
    async waitFrame(predicate: (frame: ServerFrame) => boolean) {
      const limit = AbortSignal.timeout(5_000);
      for (;;) {
        const found = frames.find(predicate);
        if (found) return found;
        limit.throwIfAborted();
        await Promise.race([
          changed.promise,
          new Promise<void>((resolve) => {
            limit.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      }
    },
    async send(value: unknown) {
      if ((value as { t: string }).t === "hello") {
        value = {
          ...(value as object),
          view: {
            epoch: 1,
            directory: "/p",
            selected: metadata.id,
            crumbs: [],
            rows: [],
          },
        };
      }
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    },
    consume() {
      for (const frame of frames.slice(cursor)) {
        if (frame.t === "index.snapshot" || frame.t === "index.patch") {
          assertEquals(
            client.receive("test", frame),
            true,
            JSON.stringify(frame),
          );
        }
      }
      cursor = frames.length;
      return client.get("test", metadata.id);
    },
  };
}

test("the socket sends readiness and live traffic before credited Inbox replay completes", async () => {
  const inbox = {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    discovered: ["/" + "a".repeat(80_000)],
  };
  const baseline = {
    t: "inbox.snapshot",
    epoch: 1,
    revision: 0,
    generation: "test",
    inbox,
  } as const;
  const f = await connectionFixture([{
    listen: () => () => {},
    inboxSnapshot: (_signal, publish) => {
      publish([JSON.stringify(baseline)]);
      return Promise.resolve();
    },
  }]);
  try {
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION, inboxFlow: true });
    const first = await f.waitFrame((x) => x.t === "inbox.fragment");
    assert(first.t === "inbox.fragment" && !first.last);
    f.connections.connection("connected");
    assert(f.frames.some((x) => x.t === "view.ready"));
    assert(f.frames.some((x) => x.t === "harness" && x.state === "connected"));
    assertEquals(f.frames.filter((x) => x.t === "inbox.fragment"), [first]);
    const receiver = new InboxReceiver();
    receiver.receive(await f.waitFrame((x) => x.t === "welcome"));
    for (let seq = 1;; seq++) {
      const packet = await f.waitFrame((x) =>
        x.t === "inbox.fragment" && x.inboxCredit === seq
      );
      const logical = receiver.receive(packet);
      assertEquals(logical.credit, seq);
      await f.send({ t: "inbox.applied", credit: seq });
      if (logical.frame) {
        assertEquals(logical.frame, baseline);
        break;
      }
    }
    assertEquals(f.closes, []);
  } finally {
    await f.close();
  }
});

test("the legacy socket paces Inbox against bufferedAmount without moving view readiness before it", async () => {
  const baseline = {
    t: "inbox.snapshot" as const,
    revision: 0,
    generation: "test",
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      discovered: [],
    },
  };
  const f = await connectionFixture([{
    listen: () => () => {},
    snapshot: () => baseline,
  }]);
  try {
    f.buffered(128 * 1024);
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    f.connections.connection("connected");
    assert(f.frames.some((x) => x.t === "harness" && x.state === "connected"));
    assertEquals(
      f.frames.filter((x) => x.t === "inbox.snapshot" || x.t === "view.ready"),
      [],
    );
    f.buffered(0);
    await f.waitFrame((x) => x.t === "view.ready");
    assertEquals(
      f.frames.filter((x) => x.t === "inbox.snapshot" || x.t === "view.ready"),
      [
        { ...baseline, epoch: 1 },
        { t: "view.ready", epoch: 1 },
      ],
    );
    assertEquals(f.frames.filter((x) => x.t === "inbox.fragment"), []);
  } finally {
    await f.close();
  }
});

const retainedScope = { kind: "projectTasks", project: "/p" } as const;

function overflowInbox() {
  let revision = 0, discovered: string[] = [];
  const generation = "overflow-fixture";
  const listeners = new Set<(frame: ServerFrame) => void>();
  const listen: FrameSource["listen"] = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const version = () => ({ generation, revision });
  const source: FrameSource = {
    listen,
    openHydration: () => ({ listen }),
    open: (view) => ({
      listen,
      inboxSnapshot: (_signal, publish) => {
        const snapshot: ServerFrame = {
          t: "inbox.snapshot",
          ...version(),
          epoch: view().epoch,
          inbox: {
            projects: [],
            tasks: [],
            seen: {},
            finishes: {},
            pathTemplates: [],
            discovered,
          },
        };
        publish([JSON.stringify(snapshot)]);
        return Promise.resolve();
      },
    }),
  };
  return {
    source,
    version,
    listeners,
    publish(path: string) {
      discovered = [path];
      revision++;
      const frame: Extract<ServerFrame, { t: "inbox.patch" }> = {
        t: "inbox.patch",
        ...version(),
        from: revision - 1,
        ops: [{ op: "discovery", directories: discovered }],
      };
      for (const listener of listeners) listener(frame);
      return frame;
    },
  };
}

async function overflowHeldBulk(
  peer: ReturnType<typeof attachPeer>,
  inbox: ReturnType<typeof overflowInbox>,
) {
  const at = peer.frames.length;
  const held = peer.bulkTurn(INBOX_PACKET_BYTES);
  // Each patch is smaller than a packet; five accumulate past four packets.
  const payload = "a".repeat(Math.floor(INBOX_PACKET_BYTES * 0.9));
  for (let i = 1; i <= 5; i++) inbox.publish(`/overflow/${i}/${payload}`);
  await held;
  assertEquals(peer.frames.slice(at).filter(isInboxBulk), []);
  assertEquals(peer.closes, []);
  await peer.bulkTurn(0);
  return `/overflow/5/${payload}`;
}

async function checkRetainedScope(
  peer: ReturnType<typeof attachPeer>,
  clientID: string,
  validator?: string,
) {
  const welcome = await peer.waitFrame((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome");
  assertEquals(welcome.hydration, 1);
  const ref = {
    id: crypto.randomUUID(),
    key: crypto.randomUUID(),
    clientID,
    window: welcome.requests.window.id,
  };
  await peer.send({
    t: "request",
    ref,
    method: "hydration.check",
    params: { scopes: [{ scope: retainedScope, validator }] },
  });
  const reply = await peer.waitFrame((frame) =>
    (frame.t === "request.result" || frame.t === "request.rejected") &&
    frame.ref.key === ref.key
  );
  assert(
    reply.t === "request.result" && reply.outcome.ok,
    JSON.stringify(reply),
  );
  await peer.send({ t: "request.received", refs: [{ ref, seq: reply.seq }] });
  return (reply.outcome.result as RpcResult<"hydration.check">).results[0];
}

test("scoped Inbox overflow retires the socket and reattachment checks the retained validator without a baseline", async () => {
  const inbox = overflowInbox();
  const f = await connectionFixture([inbox.source], {}, {
    metadataCoverage: true,
    listSessionMetadata: () =>
      Promise.resolve({ rows: [], coverage: "proven" }),
  });
  const task = {
    id: "kept",
    directory: "/p",
    name: "Kept",
    order: 0,
    sessions: [],
  };
  const row: HydrationRecord = {
    kind: "task",
    id: task.id,
    instance: null,
    updatedAt: 1,
    value: { task },
    memberships: [{ group: hydrationGroupKey(retainedScope), orderKey: "1" }],
  };
  const turns = new Set<() => void>();
  let reads = 0;
  const hydration = new InboxHydration({
    rows: () => [row].values(),
    record: () => {
      reads++;
      return row;
    },
    authority: () => "current",
    cut: () => ({
      inbox: inbox.version(),
      indexRevision: f.index.rev,
      summary: 0,
    }),
    schedule: (step) => {
      turns.add(step);
      return () => turns.delete(step);
    },
    sliceRows: 8,
  });
  const hello = { t: "hello", protocol: PROTOCOL_VERSION, hydration: 1 };
  const clientID = crypto.randomUUID();
  try {
    f.rpc.register("hydration.check", {
      execution: readExecution(() => ({ resource: "inbox-hydration" })),
      params: parseHydrationCheck,
      handler: (ctx, params) => hydration.check(params, ctx.execution?.signal),
    });
    await f.send(hello);
    assertEquals(await checkRetainedScope(f, clientID), {
      kind: "unconfirmed",
      scope: retainedScope,
    });
    for (const turn of turns) {
      turns.delete(turn);
      turn();
    }
    const retained = await checkRetainedScope(f, clientID);
    assert(retained.kind === "changed");
    assertEquals(retained.page.rows.map((row) => row.id), [task.id]);
    const before = reads;

    // Dispose must release the scoped lease even before the transport's close event.
    f.holdCloseEvent();
    await overflowHeldBulk(f, inbox);
    assertEquals(f.closes, [4001]);
    assertEquals(inbox.listeners.size, 0);
    assertEquals(f.frames.filter(isInboxBulk), []);

    const next = f.attach();
    await next.send(hello);
    assertEquals(
      await checkRetainedScope(next, clientID, retained.page.validator),
      { kind: "unchanged", scope: retainedScope },
    );
    assertEquals(reads, before);
    const delta = { ...inbox.publish("/later"), epoch: 1 };
    assertEquals(await next.waitFrame(isInboxBulk), delta);
    assertEquals(next.frames.filter(isInboxBulk), [delta]);
    assertEquals(next.closes, []);
  } finally {
    hydration.close();
    await f.close();
  }
});

test("legacy Inbox overflow rebaselines and resumes deltas on the same socket", async () => {
  const inbox = overflowInbox();
  const f = await connectionFixture([inbox.source]);
  try {
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    const welcome = await f.waitFrame((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome");
    assertEquals(welcome.hydration, undefined);
    await f.waitFrame((frame) => frame.t === "view.ready");
    const baseline = f.frames.find(isInboxBulk);
    assert(baseline?.t === "inbox.snapshot");
    assertEquals(baseline.revision, 0);

    const latest = await overflowHeldBulk(f, inbox);
    const recovered = {
      ...baseline,
      revision: 5,
      inbox: { ...baseline.inbox, discovered: [latest] },
    };
    assertEquals(
      await f.waitFrame((frame) =>
        frame.t === "inbox.snapshot" && frame.revision === 5
      ),
      recovered,
    );
    const delta = { ...inbox.publish("/later"), epoch: 1 };
    assertEquals(
      await f.waitFrame((frame) => frame.t === "inbox.patch"),
      delta,
    );
    assertEquals(f.frames.filter(isInboxBulk), [baseline, recovered, delta]);
    assertEquals(f.closes, []);
  } finally {
    await f.close();
  }
});

test("ancestor-routed attention follows its newly leased child metadata", async () => {
  const f = await connectionFixture();
  try {
    f.index.upsertMetadata(metadata);
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    await f.send({ t: "subscribe", sessionID: metadata.id });
    await f.send({
      t: "view",
      epoch: 2,
      directory: "/p",
      selected: metadata.id,
      crumbs: ["tstv1-child"],
      rows: [],
    });
    const at = f.frames.length;
    f.index.upsertMetadata({
      ...metadata,
      id: "tstv1-child",
      parentID: metadata.id,
    });
    f.connections.content("tstv1-child", {
      op: "permission.upsert",
      request: {
        id: "request",
        sessionID: "tstv1-child",
        kind: "bash",
        title: "Child permission",
        patterns: [],
        alwaysPatterns: [],
        detail: { kind: "bash", command: "true" },
        time: 1,
      },
    });
    const frames = f.frames.slice(at);
    assertEquals(frames.map((frame) => frame.t), ["index.patch", "content"]);
    const patch = frames[0];
    assertEquals(
      patch.t === "index.patch" &&
        patch.ops.some((op) =>
          op.op === "upsert" && op.entry.id === "tstv1-child"
        ),
      true,
    );
  } finally {
    await f.close();
  }
});

test("hello establishes an index baseline after already queued publications", async () => {
  const f = await connectionFixture();
  try {
    f.index.upsertMetadata(metadata);
    const hello = f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    assertEquals(
      f.consume(),
      undefined,
      "The baseline is not visible before authenticated welcome finishes",
    );
    f.index.upsertMetadata({ ...metadata, title: "Live" });
    await hello;
    assertEquals(f.consume()?.title, "Live");
  } finally {
    await f.close();
  }
});

test("resnapshot orders queued index publications before the replacement baseline", async () => {
  const f = await connectionFixture();
  try {
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    f.consume();
    f.index.upsertMetadata(metadata);
    const snapshot = f.send({ t: "resnapshot" });
    assertEquals(f.consume()?.title, "Baseline");
    f.index.upsertMetadata({ ...metadata, title: "Live" });
    await snapshot;
    assertEquals(f.consume()?.title, "Live");
  } finally {
    await f.close();
  }
});

test("reset snapshots include observer mutations without replaying their covered publications", async () => {
  const index = new IndexStore(), client = createIndex();
  assertEquals(client.receive("test", index.snapshot()), true);
  const frames: ServerFrame[] = [];
  index.listen((frame) => frames.push(frame));
  index.observe((entry) => {
    if (entry.title === "Baseline") {
      index.upsertMetadata({ ...entry, title: "Observed" });
    }
  });
  index.reset([metadata]);
  await Promise.resolve();
  for (const frame of frames) {
    if (frame.t === "index.snapshot" || frame.t === "index.patch") {
      assertEquals(client.receive("test", frame), true, JSON.stringify(frame));
    }
  }
  assertEquals(client.get("test", metadata.id)?.title, "Observed");
});

test("a rejected current view baseline retires its connection, but an overtaken baseline does not", async () => {
  const overtaken = Promise.withResolvers<ServerFrame>();
  const error = new Error("baseline unavailable");
  const diagnostics: unknown[] = [];
  let calls = 0;
  const f = await connectionFixture([{
    listen: () => () => {},
    snapshot: () => {
      switch (++calls) {
        case 2:
          return overtaken.promise;
        case 4:
          return Promise.reject(error);
        default:
          return { t: "bootstrap.complete" };
      }
    },
  }], { diagnostic: (_operation, _id, cause) => diagnostics.push(cause) });
  const view = (epoch: number) => ({
    t: "view",
    epoch,
    directory: "/p",
    crumbs: [],
    rows: [],
  });
  try {
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    const old = f.send(view(2));
    await f.send(view(3));
    overtaken.reject(error);
    await old;
    assertEquals(f.closes, []);
    await f.send(view(4));
    assertEquals(f.closes.length, 1);
    assertEquals(diagnostics, [error]);
    assertEquals(
      f.frames.flatMap((frame) =>
        frame.t === "view.ready" ? [frame.epoch] : []
      ),
      [1, 3],
    );
  } finally {
    await f.close();
  }
});

test("a standalone metadata reader without a declaration does not support scoped hydration", async () => {
  const f = await connectionFixture([], {}, {
    listSessionMetadata: () =>
      Promise.resolve({ rows: [], coverage: "unproven" }),
  });
  try {
    assertEquals(
      f.connections.rpc.context.sessionReads.supportsMetadataCoverage(),
      false,
    );
  } finally {
    await f.close();
  }
});

test("scoped attention precedes preparation and retired preparations cannot acknowledge readiness", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const overtaken = Promise.withResolvers<void>();
  const closingStarted = Promise.withResolvers<AbortSignal>();
  const closing = Promise.withResolvers<void>();
  let attentionBeforePrepare = false;
  const f = await connectionFixture(
    [{
      listen: () => () => {},
      openHydration: (view) => ({
        listen: () => () => {},
        initialFrame: () => ({ t: "hydration.attention", sessions: [] }),
        prepareView: (signal) => {
          switch (view().epoch) {
            case 1:
              attentionBeforePrepare = f.frames.some((frame) =>
                frame.t === "hydration.attention" && frame.epoch === 1
              );
              started.resolve(signal);
              return overtaken.promise;
            case 3:
              closingStarted.resolve(signal);
              return closing.promise;
            default:
              return Promise.resolve();
          }
        },
      }),
    }],
    {},
    {
      metadataCoverage: true,
      // This case does not seed any native metadata.
      listSessionMetadata: () =>
        Promise.resolve({ rows: [], coverage: "proven" }),
    },
  );
  const replace = (epoch: number) =>
    f.send({ t: "view", epoch, crumbs: [], rows: [] });
  const ready = () =>
    f.frames.flatMap((frame) => frame.t === "view.ready" ? [frame.epoch] : []);
  try {
    assertEquals(
      f.connections.rpc.context.sessionReads.supportsMetadataCoverage(),
      true,
    );
    const hello = f.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      hydration: 1,
    });
    const initial = await Promise.race([
      started.promise,
      hello.then(() => null),
    ]);
    assertEquals(attentionBeforePrepare, true);
    assertEquals(ready(), []);
    await replace(2);
    assertEquals(initial?.aborted, true);
    overtaken.resolve();
    await hello;
    assertEquals(ready(), [2]);

    const last = replace(3);
    const closingSignal = await Promise.race([
      closingStarted.promise,
      last.then(() => null),
    ]);
    f.connections.close();
    assertEquals(closingSignal?.aborted, true);
    closing.resolve();
    await last;
    assertEquals(ready(), [2]);
    assertEquals(
      f.frames.flatMap((frame) =>
        frame.t === "hydration.attention" ? [frame.epoch] : []
      ),
      [1],
    );
  } finally {
    overtaken.resolve();
    closing.resolve();
    await f.close();
  }
});

test("unavailable project order cannot interrupt a broadcast and retries the same revision", async () => {
  const error = new Error("order unavailable");
  const diagnostics: unknown[] = [];
  let revision = 1, unavailable = false;
  const f = await connectionFixture([], {
    projectOrder: {
      get revision() {
        return revision;
      },
      frame() {
        if (unavailable) throw error;
        return { t: "projects.order", revision, projects: [] };
      },
      listen: () => () => {},
    },
    diagnostic: (_operation, _id, cause) => diagnostics.push(cause),
  });
  try {
    await f.send({ t: "hello", protocol: PROTOCOL_VERSION });
    const start = f.frames.length;
    revision++;
    unavailable = true;
    f.connections.broadcast({ t: "bootstrap.complete" });
    assertEquals(f.frames.slice(start).map((frame) => frame.t), [
      "bootstrap.complete",
    ]);
    assertEquals(diagnostics, [error]);
    unavailable = false;
    f.connections.broadcast({ t: "bootstrap.complete" });
    assertEquals(f.frames.slice(start + 1).map((frame) => frame.t), [
      "projects.order",
      "bootstrap.complete",
    ]);
  } finally {
    await f.close();
  }
});

test("a selected transcript resume miss accepts the refill before replayed and fresh background reads", async () => {
  const sessions = {
    selected: metadata.id,
    replay: "tstv1-replay",
    before: "tstv1-before",
    after: "tstv1-after",
  };
  const canonical = Object.values(sessions).map((sessionID) =>
    canonicalRequest({ sessionID })
  ).concat(canonicalRequest({ ids: [] }));
  // Resolve all other fingerprints without introducing competing async I/O.
  const fingerprints = new Map(
    await Promise.all(
      canonical.map(async (key) =>
        [key, await requestFingerprint(key)] as const
      ),
    ),
  );
  const fingerprintStarted = Promise.withResolvers<void>();
  const selectedFingerprint = Promise.withResolvers<string>();
  const selectedInput = canonicalRequest({ sessionID: sessions.selected });
  const fingerprinted = new Set<string>();
  let holdSelected = false;
  const f = await connectionFixture(); // No replay source is bound.
  const coordinator = f.connections.requests.coordinator;
  const clientID = crypto.randomUUID();
  const refFor = (window: string): RequestRef => ({
    id: crypto.randomUUID(),
    key: crypto.randomUUID(),
    clientID,
    window,
  });
  const hello = {
    t: "hello",
    protocol: PROTOCOL_VERSION,
    transcriptResume: true,
  };
  async function open(peer: ReturnType<typeof attachPeer>) {
    await peer.send(hello);
    const welcome = await peer.waitFrame((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome" && welcome.transcriptResume === true);
    return welcome.requests.window.id;
  }
  function messages(ref: RequestRef, sessionID: string) {
    return {
      t: "request",
      ref,
      method: "session.messages",
      params: { sessionID },
    };
  }
  async function settled(peer: ReturnType<typeof attachPeer>, ref: RequestRef) {
    const frame = await peer.waitFrame((frame) =>
      (frame.t === "request.result" || frame.t === "request.rejected") &&
      frame.ref.key === ref.key
    );
    assert(
      frame.t === "request.result" && frame.outcome.ok,
      JSON.stringify(frame),
    );
    return frame.outcome.result;
  }
  try {
    registerSessions(f.rpc, f.rpc.context.harness);
    coordinator.options.fingerprint = (input) => {
      if (holdSelected) fingerprinted.add(input);
      if (holdSelected && input === selectedInput) {
        fingerprintStarted.resolve();
        return selectedFingerprint.promise;
      }
      return Promise.resolve(fingerprints.get(input)!);
    };
    f.index.upsertMetadata(metadata);
    const window = await open(f);
    await f.send({ t: "subscribe", sessionID: sessions.selected });
    const initial = refFor(window);
    await f.send(messages(initial, sessions.selected));
    const from = transcriptPosition(await settled(f, initial));
    assert(from, "the first socket supplied a valid transcript position");

    const replay = refFor(window);
    await f.send(messages(replay, sessions.replay));
    f.disconnect();
    await coordinator.idle();
    assertEquals(f.closes, [1000]);
    assertEquals(
      f.frames.filter((frame) =>
        frame.t === "request.accepted" && frame.ref.key === replay.key
      ),
      [],
    );

    const marker = f.attach();
    const markerRef = refFor(await open(marker));
    const next = f.attach();
    const nextWindow = await open(next);
    await next.send({ t: "subscribe", sessionID: sessions.selected, from });
    assertEquals(
      await next.waitFrame((frame) => frame.t === "transcript.resume"),
      { t: "transcript.resume", sessionID: sessions.selected },
    );

    const selected = refFor(nextWindow);
    const before = refFor(nextWindow);
    const after = refFor(nextWindow);
    holdSelected = true;
    const resuming = next.send({
      t: "request.resume",
      items: [{ ref: replay, after: 0 }],
    });
    const sentBefore = next.send(messages(before, sessions.before));
    const refilling = next.send(messages(selected, sessions.selected));
    await bounded(
      "selected refill reaches fingerprint",
      fingerprintStarted.promise,
    );
    const sentAfter = next.send(messages(after, sessions.after));

    // This unrelated peer's metadata read takes a real admission turn without
    // needing the replacement socket's potentially blocked transcript queue.
    await marker.send({
      t: "request",
      ref: markerRef,
      method: "sessions.identities",
      params: { ids: [] },
    });
    assertEquals(await settled(marker, markerRef), []);
    assert(fingerprinted.has(canonicalRequest({ sessionID: sessions.before })));
    assert(fingerprinted.has(canonicalRequest({ sessionID: sessions.after })));
    selectedFingerprint.resolve(fingerprints.get(selectedInput)!);
    await bounded(
      "replacement request ingress",
      Promise.all([
        resuming,
        sentBefore,
        refilling,
        sentAfter,
      ]),
    );

    const expected = [
      { ref: selected, replayed: false, sessionID: sessions.selected },
      { ref: replay, replayed: true, sessionID: sessions.replay },
      { ref: before, replayed: false, sessionID: sessions.before },
      { ref: after, replayed: false, sessionID: sessions.after },
    ];
    await Promise.all(expected.map(async ({ ref, sessionID }) => {
      const result = await settled(next, ref) as RpcResult<"session.messages">;
      assert("sessionID" in result, JSON.stringify(result));
      assertEquals(result.sessionID, sessionID);
    }));
    assertEquals(next.closes, []);
    assertEquals(
      next.frames.filter((frame) => frame.t === "request.rejected"),
      [],
    );
    assertEquals(
      next.frames.flatMap((frame) =>
        frame.t === "request.accepted"
          ? [{ ref: frame.ref, replayed: frame.replayed }]
          : []
      ),
      expected.map(({ ref, replayed }) => ({ ref, replayed })),
    );
  } finally {
    selectedFingerprint.resolve(fingerprints.get(selectedInput)!);
    await f.close();
  }
});
