// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import {
  heldTranscriptsMigrations,
  OtkDb,
  SessionDirectory,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { RequestFailure } from "@otk/client";
import { type Harness, HarnessError, type HarnessSink } from "@otk/harness";
import type { IndexMetadata, RpcResult, SessionListPage } from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { register as registerSessions } from "../../../core/features/sessions.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { bindReportedReads } from "../../../core/reports/reads.ts";
import type { ReportBridge } from "../../../core/reports/bridge.ts";
import { startInstance } from "../../../core/service.ts";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { SessionHierarchy } from "../../../core/index/session-hierarchy.ts";
import {
  isProviderAuthFailure,
  isUnavailableListFailure,
  SessionReads,
} from "../../../core/index/session-reads.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { TranscriptReadRace } from "@otk/harness";
import { cfg, fixture } from "./support.ts";

const directory = "/project";
const id = (name: string) => `tstv1-${name}`;
function row(
  name: string,
  timeUpdated: number,
  parentID?: string,
): IndexMetadata {
  return {
    id: id(name),
    projectID: "project",
    directory,
    title: name,
    parentID,
    timeCreated: 1,
    timeUpdated,
    status: "idle",
    archived: false,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

function backend(name: string, rows: IndexMetadata[]) {
  let sink: HarnessSink;
  const calls: unknown[] = [];
  const session = (key: string) => {
    const found = rows.find((row) => row.id === key);
    if (!found) {
      throw new HarnessError("session", `Native ${name} could not find ${key}`);
    }
    return {
      ...fixturePage(key).session,
      ...found,
      time: { created: found.timeCreated, updated: found.timeUpdated },
    };
  };
  const harness: Harness = {
    core: {
      kind: "fixture",
      version: "1",
      start(target) {
        sink = target;
        sink.connection?.("connected");
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions: (key, count) => calls.push(["subscriptions", key, count]),
      identities(keys) {
        calls.push(["identities", ...keys]);
        // Return source order, not request order.
        return Promise.resolve(
          rows.filter(({ id }) => keys.includes(id)).map((
            { id, directory, parentID },
          ) => ({ id, directory, parentID })),
        );
      },
      async getSession(key) {
        calls.push(["get", key]);
        return await Promise.resolve(session(key));
      },
      listChildren: () => Promise.resolve([]),
      listSessions(input) {
        calls.push(["list", input.parentID ?? null, input.before ?? null]);
        const start = input.before ? Number(input.before.split(":").at(-1)) : 0;
        if (input.before && !input.before.startsWith(`${name}:`)) {
          throw new Error(`Foreign cursor: ${input.before}`);
        }
        const limit = input.limit!;
        const filtered = rows.filter((row) =>
          (typeof input.parentID === "string"
            ? row.parentID === input.parentID
            : row.directory === input.directory &&
              (input.parentID !== null || !row.parentID)) &&
          (!input.query || row.title.includes(input.query))
        ).sort((a, b) =>
          b.timeUpdated - a.timeUpdated || (a.id < b.id ? 1 : -1)
        );
        return Promise.resolve({
          items: filtered.slice(start, start + limit),
          older: start + limit < filtered.length
            ? `${name}:${start + limit}`
            : null,
          generation: name,
        });
      },
      async listMessages(key, { before }) {
        calls.push(["messages", key]);
        return await Promise.resolve(
          fixturePage(key, [], before, session(key)),
        );
      },
      async snapshotMessages(key, { before }) {
        calls.push(["snapshot", key]);
        return await Promise.resolve(
          fixturePage(key, [], before, session(key)),
        );
      },
      createSession: () => Promise.reject(new Error("Unexpected creation")),
    },
    capabilities: {},
  };
  return {
    harness,
    calls,
    get sink() {
      return sink;
    },
  };
}

async function settings() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  return config;
}

async function socket(port: number) {
  const client = new WsClient(`http://127.0.0.1:${port}`);
  await client.connect();
  return client;
}

test("sessions.identities preserves admission through every ancestor lookup", async function identityAncestryAdmission() {
  const root = row("root", 1);
  const parent = row("parent", 2, root.id);
  const child = row("child", 3, parent.id);
  const host = backend("host", [root, parent, child]);
  const rpc = new RpcRegistry(host.harness, undefined);
  const hierarchy = new SessionHierarchy();
  registerSessions(rpc, host.harness, undefined, undefined, hierarchy);
  const calls: unknown[] = [];
  const identities = host.harness.core.identities;
  host.harness.core.identities = (keys, signal, priority) => {
    calls.push({ keys, signal, priority });
    return identities(keys, signal);
  };
  const signal = new AbortController().signal;
  for (const admission of [undefined, "interactive", "background"] as const) {
    hierarchy.reset([]);
    calls.length = 0;
    const prepared = rpc.prepare("sessions.identities", { ids: [child.id] });
    const rows = await prepared.run(
      admission && {
        admission,
        signal,
        key: { clientID: "client", key: "identity", window: "window" },
        progress() {},
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
        local() {
          throw new Error("Unexpected local write");
        },
      },
      { id: "identity", signal, defer() {} },
    ) as RpcResult<"sessions.identities">;
    assertEquals(rows[0]?.hierarchy?.rootID, root.id);
    const priority = admission === "background" ? "background" : "user";
    assertEquals(
      calls,
      [child, parent, root].map(({ id }) => ({ keys: [id], signal, priority })),
    );
  }
});

test("guarded identities forward independent priorities", async function guardedIdentityAdmission() {
  const child = row("child", 1);
  const host = backend("host", [child]);
  const calls: unknown[] = [];
  const identities = host.harness.core.identities;
  host.harness.core.identities = (keys, signal, priority = "user") => {
    calls.push({ keys, signal, priority });
    return identities(keys, signal);
  };
  const reads = new SessionReads(() => ({ core: host.harness.core }));
  const bound = reads.for(host);
  const signal = new AbortController().signal;
  const results = await Promise.all([
    bound.identities([child.id], signal, "background"),
    bound.identities([child.id], signal),
  ]);
  assertEquals(results.map((rows) => rows.map(({ id }) => id)), [
    [child.id],
    [child.id],
  ]);
  assertEquals(calls, [
    { keys: [child.id], signal, priority: "background" },
    { keys: [child.id], signal, priority: "user" },
  ]);
});

test("native readiness supersedes a retained first-page preview even while history is pending", async function previewUntilNativeReady() {
  const config = await settings();
  const descriptor = {
    id: "host",
    kind: "fixture",
    digestStatePath: config.state.path,
  };
  const host = backend("native", []);
  const digest = new InstanceDigest(descriptor, {
    provider: "opencode-v1",
    native: {
      harness: config.harness,
      index: config.index,
      attachments: config.attachments,
    },
    policy: config.digest,
  }, () => {});
  const instances = new InstanceRegistry(descriptor, host.harness, digest);
  const owner = instances.default;
  const db = new OtkDb(config.state.path, [sessionOwnersMigrations], {
    busyms: 0,
  });
  const reads = new SessionReads(
    () => ({ core: host.harness.core }),
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  const cached = row("retained", 1);
  let retainedReads = 0;
  digest.bridge.retainedList = () => {
    retainedReads++;
    return Promise.resolve([cached]);
  };
  try {
    await owner.start({} as HarnessSink);
    owner.historyStarted();
    const input = { directory, limit: 1 };
    const signal = new AbortController().signal;
    const preview = await reads.retainedList(input, signal);
    assertEquals(preview?.items.map(({ id }) => id), [cached.id]);

    // Native readiness is published after this cache lookup starts, but before
    // the awaiting list handler could return the preview as its result.
    const overtaken = reads.retainedList(input, signal);
    owner.connectionState = "connected";
    assertEquals(await overtaken, undefined);
    assertEquals(await reads.retainedList(input, signal), undefined);
    assertEquals(retainedReads, 2);
    assert(owner.initialInventoryPending);
  } finally {
    await owner.stop();
    await db.close();
  }
});

test("native absence settles with history pending; a partial lookup stays unconfirmed and resolves later", async function distinguishNativeAbsence() {
  const db = new OtkDb(await fixture(), [heldTranscriptsMigrations], {
    busyms: 0,
  });
  try {
    const directory = new SessionDirectory(db);
    const definitive = backend("native", []);
    const partialRows: IndexMetadata[] = [];
    const partial = backend("partial", partialRows);
    const nativeKey = id("definitive"), pending = row("provisional", 1);
    const key = (sessionID: string) => ({ instanceID: "host", sessionID });
    let historyPending = true;
    let generation = "first";
    const retired = Promise.withResolvers<void>();
    const witness = Promise.withResolvers<void>();
    const consult = definitive.harness.core.identities.bind(
      definitive.harness.core,
    );
    definitive.harness.core.identities = async (keys, signal) => {
      if (keys.includes(id("retired"))) {
        witness.resolve();
        await retired.promise;
      }
      return await consult(keys, signal);
    };
    const reads = new SessionReads(
      () => ({ core: partial.harness.core }),
      undefined,
      undefined,
      directory,
    );
    const bind = (harness: Harness) =>
      reads.for({
        harness,
        get historyPending() {
          return historyPending;
        },
        get providerGeneration() {
          return generation;
        },
        sessionAdmission: {
          instanceID: "host",
          generation: 1,
          active: () => true,
          owns: () => false,
          allows: () => true,
          claim: () => true,
        },
      });
    const native = bind({
      ...definitive.harness,
      core: { ...definitive.harness.core, completeIdentityLookup: true },
    });
    const indexOnly = bind(partial.harness);
    const terminal = await assertRejects(
      () => native.getSession(nativeKey),
      ExecutionFailure,
    );
    assertEquals(terminal.failure.code, "session.missing");
    assertEquals(directory.verdict(key(nativeKey)).state, "missing");
    assertEquals(definitive.calls, [["identities", nativeKey]]);
    assertEquals(historyPending, true);

    const uncertain = await assertRejects(
      () => indexOnly.getSession(pending.id),
      OperationFailure,
    );
    assertEquals(uncertain.code, "session.unconfirmed");
    assertEquals(directory.verdict(key(pending.id)).state, "live");
    assertEquals(partial.calls, [["identities", pending.id]]);
    partialRows.push(pending);
    historyPending = false;
    assertEquals((await indexOnly.getSession(pending.id)).id, pending.id);

    const oldKey = id("retired");
    const old = assertRejects(
      () => native.getSession(oldKey),
      OperationFailure,
    );
    await witness.promise;
    generation = "replacement";
    retired.resolve();
    assertEquals((await old).code, "session.unconfirmed");
    assertEquals(directory.verdict(key(oldKey)).state, "live");
  } finally {
    await db.close();
  }
});

test("a native transcript race settles the read without a public failure", async () => {
  const config = await settings(), item = row("superseded", 1);
  const host = backend("host", [item]);
  const read = host.harness.core.listMessages;
  const version = { generation: 1, revision: 0 };
  const clock = { epoch: "current", seq: 0 };
  host.harness.core.listMessages = (sessionID, options, signal) =>
    options.before
      ? Promise.reject(
        new TranscriptReadRace({ owner: { sessionID }, version, clock }),
      )
      : read(sessionID, options, signal);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    host.sink.indexUpsert(item);
    const client = await socket(app.server.addr.port);
    const result = await client.rpc<RpcResult<"session.messages">>(
      "session.messages",
      {
        sessionID: item.id,
        before: "retired-cursor",
        readOutcome: true,
      },
    );
    assertEquals("kind" in result ? result.kind : undefined, "superseded");
    assertEquals("owner" in result ? result.owner : undefined, {
      instanceID: "host",
      sessionID: item.id,
    });
    assertEquals(result.version, version);
    assertEquals(result.clock, clock);
    assertEquals(
      client.frames.filter((frame) =>
        frame.t === "error" || frame.t === "request.rejected" ||
        frame.t === "request.result" && !frame.outcome.ok
      ),
      [],
    );
  } finally {
    await app.stop();
  }
});

test("a producer reset reaches only its admitted transcript subscriptions", async () => {
  const config = await settings();
  const a = row("owned-a", 1), b = row("owned-b", 1);
  const host = backend("host", [a]), other = backend("other", [b]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    host.sink.indexUpsert(a);
    other.sink.indexUpsert(b);
    const client = await socket(app.server.addr.port);
    for (const sessionID of [a.id, b.id]) {
      client.send({ t: "subscribe", sessionID });
      await client.rpc("session.messages", { sessionID });
    }
    const version = { generation: 2, revision: 0 };
    host.sink.invalidate({ version });
    other.sink.invalidate({ sessionID: a.id, version });
    await client.rpc("session.messages", { sessionID: b.id }); // wire barrier
    assertEquals(
      client.frames.filter((frame) => frame.t === "transcript.invalidated"),
      [
        {
          t: "transcript.invalidated",
          instanceID: "host",
          sessionID: a.id,
          version,
        },
      ],
    );
  } finally {
    await app.stop();
  }
});

for (const preferred of ["assigned", "closed", "unassigned", undefined]) {
  test(`project default uses retained task ownership with ${preferred ?? "no"} memory`, async function taskOwnedProjectDefault() {
    const config = await settings();
    const directory = "/repo", tree = "/tree";
    const assigned = { ...row("assigned", 1), directory: tree };
    const closed = { ...row("closed", 3), directory };
    const unassigned = { ...row("unassigned", 4), directory: tree };
    const local = { ...row("local", 2), directory };
    const rows = [assigned, closed, unassigned, local];
    const host = backend("host", rows);
    const instances = new InstanceRegistry(
      { id: "host", kind: "fixture" },
      host.harness,
    );
    const app = await startApplication(config, instances, config.state.path);
    let client: WsClient | undefined;
    try {
      app.index.projectSeeds([directory, tree].map((leafDirectory) => ({
        directory: leafDirectory,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current" as const,
        topology: {
          repoID: assigned.projectID,
          canonicalRoot: directory,
          leafDirectory,
          ...(leafDirectory === tree ? { parentDirectory: directory } : {}),
        },
      })));
      host.sink.indexReset(rows);
      client = await socket(app.server.addr.port);
      await client.rpc("tasks.create", {
        directory,
        name: "Task on the main checkout",
        sessions: [assigned.id, closed.id],
      });
      for (const { id: sessionID } of [assigned, closed, unassigned]) {
        await client.rpc("sessions.opened", { sessionID, opened: true });
      }
      await client.rpc("sessions.opened", {
        sessionID: closed.id,
        opened: false,
      });
      host.calls.length = 0;
      assertEquals(
        await client.rpc("navigation.default", {
          directory,
          ...(preferred ? { preferred: id(preferred) } : {}),
        }),
        {
          destination: assigned.id,
          ...(preferred && {
            remembered: preferred === "assigned"
              ? "selected"
              : preferred === "closed"
              ? "closed"
              : "outOfProject",
          }),
        },
      );
      assertEquals(
        host.calls,
        preferred ? [["identities", id(preferred)]] : [],
      );
      assertEquals(
        app.index.hierarchy.node(assigned.id)?.projectDirectory,
        tree,
      );
      if (preferred === undefined) {
        const destination = () =>
          client!.rpc("navigation.default", { directory });
        await client.rpc("sessions.opened", {
          sessionID: local.id,
          opened: true,
        });
        assertEquals(await destination(), { destination: local.id });
        await client.rpc("tasks.create", {
          directory: tree,
          name: "Task on the worktree",
          sessions: [local.id],
        });
        assertEquals(await destination(), { destination: local.id });
      }
    } finally {
      client?.close();
      await app.stop();
    }
  });
}

test("session reads partition by owner, preserve request order and never probe unknown IDs", async () => {
  const config = await settings();
  const root = row("b", 3),
    helper = { ...row("helper", 4, root.id), directory: "/elsewhere" };
  const host = backend("host", [
    row("a", 2),
    row("c", 1),
    row("missing", 99),
    root,
  ]);
  const other = backend("other", [helper, root]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  let client: WsClient | undefined;
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    host.sink.indexReset([row("a", 2), row("c", 1)]);
    other.sink.indexReset([helper, root]);
    client = await socket(app.server.addr.port);
    const rpc = app.connections.rpc;
    const rows = await rpc.dispatch("sessions.identities", {
      ids: [id("c"), root.id, id("missing"), id("a"), helper.id],
    }) as RpcResult<"sessions.identities">;
    assertEquals(rows.map((r) => r.id), [id("c"), root.id, id("a"), helper.id]);
    assertEquals(host.calls, [["identities", id("c"), id("a")]]);
    assertEquals(other.calls, [["identities", root.id, helper.id]]);
    assertEquals(rows.at(-1)?.hierarchy?.rootID, root.id);
    assertEquals(
      (await rpc.dispatch("session.get", { sessionID: root.id }) as {
        title: string;
      }).title,
      "b",
    );
    assertEquals(
      (await rpc.dispatch("session.children", {
        sessionID: root.id,
      }) as SessionListPage).items.map((r) => r.id),
      [helper.id],
    );
    const preferred = { directory, preferred: root.id };
    // D103: "I need to be able to close them, and open them."
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: null,
      remembered: "notOpened",
    });
    await client.rpc("sessions.opened", { sessionID: root.id, opened: true });
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: root.id,
      remembered: "selected",
    });
    await client.rpc("sessions.opened", {
      sessionID: root.id,
      opened: false,
    });
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: null,
      remembered: "closed",
    });
    await client.rpc("sessions.opened", { sessionID: root.id, opened: true });
    assertEquals(
      (await rpc.dispatch("session.messages", { sessionID: root.id }) as {
        sessionID: string;
      }).sessionID,
      root.id,
    );
    assertEquals(
      (await rpc.dispatch("history.messages", { sessionID: root.id }) as {
        sessionID: string;
      }).sessionID,
      root.id,
    );
    assertEquals(
      (await client.rpc("tasks.promote", { sessionID: helper.id }) as {
        sessions: string[];
      }).sessions,
      [root.id],
    );
    assert(
      other.calls.some((call) =>
        JSON.stringify(call) === JSON.stringify(["messages", root.id])
      ),
    );
    assert(
      other.calls.some((call) =>
        JSON.stringify(call) === JSON.stringify(["snapshot", root.id])
      ),
    );
    await assertRejects(() =>
      rpc.dispatch("session.get", { sessionID: id("missing") })
    );
    assertEquals(host.calls, [["identities", id("c"), id("a")]]);
  } finally {
    await client?.close();
    await app.stop();
  }
});

test("directory pages merge opaque owner cursors, including ties and partially consumed pages", async () => {
  const config = await settings();
  const host = backend("host", [
    row("a", 8),
    row("z", 7),
    row("x", 6),
    row("b", 5),
    row("last", 1),
  ]);
  const other = backend("other", [
    row("y", 7),
    row("c", 4),
    row("d", 3),
    row("e", 2),
  ]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    const rpc = app.connections.rpc;
    const list = (before?: string) =>
      rpc.dispatch("sessions.list", { directory, limit: 2, before }) as Promise<
        SessionListPage
      >;
    const single = await list();
    assertEquals(single.items.map((r) => r.title), ["a", "z"]);
    assertEquals(single.older, "host:2");
    assertEquals(single.load.generation, "host");
    assertEquals((await list(single.older!)).items.map((r) => r.title), [
      "x",
      "b",
    ]);
    assertEquals(single.items[0].hierarchy?.rootID, id("a"));

    const second = instances.add(
      { id: "other", kind: "fixture" },
      other.harness,
    );
    await startInstance(second, app.index, app.ownership, app.connections);
    // Neither native catalog is required to have published its inventory yet.
    const result = [];
    let before: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await list(before);
      const repeated = await list(before);
      assertEquals(page.items, repeated.items);
      assertEquals(page.older, repeated.older);
      result.push(page.items.map((r) => r.title));
      before = page.older ?? undefined;
    }
    assertEquals(result, [["a", "z"], ["y", "x"], ["b", "c"], ["d", "e"], [
      "last",
    ]]);
    assertEquals(before, undefined);
    assertEquals(app.ownership.get(id("y")), "other");
  } finally {
    await app.stop();
  }
});

test("socket subscription counts bind at admission and release only the actual owner", async () => {
  const config = await settings(), pending = row("pending", 1);
  const host = backend("host", []), other = backend("other", [pending]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    const a = await socket(app.server.addr.port),
      b = await socket(app.server.addr.port);
    a.send({ t: "subscribe", sessionID: pending.id });
    a.send({ t: "subscribe", sessionID: pending.id });
    b.send({ t: "subscribe", sessionID: pending.id });
    b.send({ t: "subscribe", sessionID: id("abandoned") });
    b.send({ t: "unsubscribe", sessionID: id("abandoned") });
    await Promise.all([a.rpc("prefs.get", {}), b.rpc("prefs.get", {})]);
    assertEquals(host.calls, []);
    assertEquals(other.calls, []);
    other.sink.indexUpsert(pending);
    other.sink.indexUpsert(row("abandoned", 1));
    await Promise.resolve();
    assertEquals(other.calls, [["subscriptions", pending.id, 2]]);
    a.send({ t: "unsubscribe", sessionID: pending.id });
    await a.rpc("prefs.get", {});
    await app.stop();
    assertEquals(
      other.calls,
      [2, 1, 0].map((count) => ["subscriptions", pending.id, count]),
    );
    assertEquals(host.calls, []);
  } finally {
    await app.stop();
  }
});

test("sole host serves a read during restart indexing and publishes diagnosed failures", async () => {
  const config = await settings(), legacy = row("legacy", 1);
  const initial = backend("host", [legacy]);
  const first = await startApplication(
    config,
    new InstanceRegistry({ id: "host", kind: "fixture" }, initial.harness),
    config.state.path,
  );
  assertEquals(first.ownership.get(legacy.id), undefined);
  await first.stop();

  const host = backend("host", [legacy]);
  const started = Promise.withResolvers<void>(),
    known = Promise.withResolvers<void>();
  const get = host.harness.core.getSession.bind(host.harness.core);
  host.harness.core.getSession = async (id, signal, purpose) => {
    if (id === legacy.id) {
      started.resolve();
      await known.promise;
    }
    return await get(id, signal, purpose);
  };
  const logs: string[] = [];
  const app = await startApplication(
    config,
    new InstanceRegistry({ id: "host", kind: "fixture" }, host.harness),
    config.state.path,
    {
      diagnostic: (_level, message) => logs.push(message),
    },
  );
  try {
    const ws = await socket(app.server.addr.port);
    const reading = ws.rpc<RpcResult<"session.get">>("session.get", {
      sessionID: legacy.id,
    });
    // Both paths must settle; a premature routing rejection must fail this test, not hang it.
    await Promise.race([started.promise, reading]);
    // Plan decision 3: the Session Directory's identity probe is the native
    // proof that admits the unowned session before its body read.
    assertEquals(app.ownership.get(legacy.id), "host");
    assertEquals(app.index.getMetadata(legacy.id), undefined);
    known.resolve();
    assertEquals((await reading).id, legacy.id);
    assertEquals(app.ownership.get(legacy.id), "host");
    assertEquals(
      (await ws.rpc<RpcResult<"session.get">>("session.get", {
        sessionID: legacy.id,
      })).id,
      legacy.id,
    );
    const error = await assertRejects(
      () => ws.rpc("session.get", { sessionID: id("absent") }),
      RequestFailure,
    );
    // The probe found no such session: the Directory refuses the read
    // without asking native for it, and the refusal is diagnosed.
    assertEquals(error.failure.code, "session.missing");
    assert(
      logs.some((line) =>
        line.includes(
          `operation session.get ${error.failure.diagnosticID}: That session is no longer available.`,
        )
      ),
    );
    assertEquals(app.ownership.get(id("absent")), undefined);
  } finally {
    known.resolve();
    await app.stop();
  }
});

test("multi-instance session listing isolates per-source provider-auth and unavailable failures", async () => {
  assertEquals(
    isProviderAuthFailure(
      new OperationFailure("rejected", "provider-auth", undefined),
    ),
    true,
  );
  assertEquals(
    isProviderAuthFailure(
      new OperationFailure("unavailable", "native.unavailable", undefined),
    ),
    false,
  );
  assertEquals(
    isUnavailableListFailure(
      new OperationFailure("rejected", "provider-auth", undefined),
    ),
    true,
  );
  assertEquals(
    isUnavailableListFailure(
      new OperationFailure("unavailable", "native.unavailable", undefined),
    ),
    true,
  );
  assertEquals(
    isUnavailableListFailure(new HarnessError("unavailable", "down")),
    true,
  );
  assertEquals(
    isUnavailableListFailure(
      new OperationFailure("rejected", "native.rejected", undefined),
    ),
    false,
  );

  const config = await settings();
  const host = backend("host", [row("a", 3), row("b", 2), row("c", 1)]);
  const authFailing = backend("auth", []);
  const authFailure = () =>
    new OperationFailure("rejected", "provider-auth", undefined, {
      reason: "Sign in to provider in Settings > Providers",
    });
  let authCalls = 0;
  authFailing.harness.core.listSessions = () => {
    authCalls++;
    return Promise.reject(authFailure());
  };
  const unavailable = backend("down", []);
  unavailable.harness.core.listSessions = () =>
    Promise.reject(
      new OperationFailure("unavailable", "native.unavailable", undefined, {
        reason: "The agent is unavailable.",
      }),
    );

  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add(
    { id: "auth", kind: "fixture" },
    authFailing.harness,
  );
  const third = instances.add(
    { id: "down", kind: "fixture" },
    unavailable.harness,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    await startInstance(third, app.index, app.ownership, app.connections);
    const rpc = app.connections.rpc;
    const firstPage = await rpc.dispatch("sessions.list", {
      directory,
      limit: 2,
    }) as SessionListPage;
    assertEquals(firstPage.items.map((item) => item.title), ["a", "b"]);
    assert(firstPage.older !== null);
    const secondPage = await rpc.dispatch("sessions.list", {
      directory,
      limit: 2,
      before: firstPage.older,
    }) as SessionListPage;
    assertEquals(secondPage.items.map((item) => item.title), ["c"]);
    assertEquals(secondPage.older, null);
    assertEquals(authCalls, 1);
  } finally {
    await app.stop();
  }

  // When every serving source fails with provider-auth (multi-source and
  // single-source), project listing settles empty instead of throwing per project.
  const onlyAuthA = backend("auth-a", []);
  onlyAuthA.harness.core.listSessions = () => Promise.reject(authFailure());
  const onlyAuthB = backend("auth-b", []);
  onlyAuthB.harness.core.listSessions = () => Promise.reject(authFailure());
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  try {
    const solo = new InstanceRegistry(
      { id: "auth-a", kind: "fixture" },
      onlyAuthA.harness,
    );
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const diagnostics: string[] = [];
    const reads = new SessionReads(
      () => ({ core: onlyAuthA.harness.core }),
      solo,
      ownership,
      undefined,
      (_level, message) => diagnostics.push(message),
    );
    await solo.default.start({} as HarnessSink);
    solo.default.connectionState = "connected";
    const singleEmpty = await reads.listSessions({ directory, limit: 5 });
    assertEquals(singleEmpty.items, []);
    assertEquals(singleEmpty.older, null);
    // Repeated project reads deduplicate the per-instance diagnostic.
    await reads.listSessions({ directory: "/project-2", limit: 5 });
    assertEquals(diagnostics.length, 1);

    const extra = solo.add(
      { id: "auth-b", kind: "fixture" },
      onlyAuthB.harness,
    );
    await extra.start({} as HarnessSink);
    extra.connectionState = "connected";
    const multiEmpty = await reads.listSessions({ directory, limit: 5 });
    assertEquals(multiEmpty.items, []);
    assertEquals(multiEmpty.older, null);
    assertEquals(diagnostics.length, 2);
    await extra.stop();
    await solo.default.stop();
  } finally {
    await db.close();
  }
});

test("aggregate pagination keeps native cursor order when mergeListed advances timeUpdated", async () => {
  const config = await settings();
  const a = backend("a", [row("a1", 10), row("a2", 9)]);
  const b = backend("b", [row("b1", 8)]);
  let mergedA2 = false;
  bindReportedReads(a.harness.core, () =>
    ({
      mergeListed(items: readonly IndexMetadata[]) {
        return items.map((item: IndexMetadata) => {
          if (item.id === id("a2")) {
            mergedA2 = true;
            return { ...item, timeUpdated: 20 };
          }
          return item;
        });
      },
    }) as unknown as ReportBridge);
  const instances = new InstanceRegistry(
    { id: "a", kind: "fixture" },
    a.harness,
  );
  const second = instances.add({ id: "b", kind: "fixture" }, b.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    const ws = await socket(app.server.addr.port);
    const p1 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
    });
    assertEquals(p1.items.map((item) => item.id), [id("a1")]);
    assert(p1.older);
    const p2 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
      before: p1.older,
    });
    assert(mergedA2);
    assertEquals(p2.items.map((item) => item.id), [id("a2")]);
    assert(p2.older);
    const p3 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
      before: p2.older,
    });
    assertEquals(p3.items.map((item) => item.id), [id("b1")]);
  } finally {
    await app.stop();
  }
});
