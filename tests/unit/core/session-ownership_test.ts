// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import type { DigestIndexDelta, SessionMetadata } from "@otk/protocol";
import { OtkDb, prefsMigrations } from "@otk/store";
import { startApplication } from "../../../application.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { startInstance } from "../../../core/service.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

const hostID = "tstv1-shared", otherID = "tstv1-other";
const parentID = "tstv1-cold-parent", childID = "tstv1-child";
const content = {
  op: "permission.remove",
  requestID: "pending",
  sessionID: hostID,
} as const;
function row(id: string, parentID?: string): SessionMetadata {
  return {
    id,
    projectID: "project",
    directory: "/project",
    title: id,
    timeCreated: 1,
    timeUpdated: 2,
    status: "idle",
    archived: false,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...(parentID ? { parentID } : {}),
  };
}
function digest(id: string, deleted = false): DigestIndexDelta {
  return {
    id,
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: deleted ? { at: 3, how: "provider" } : null,
  };
}
function publisher(id: string, createID = id) {
  let sink: HarnessSink;
  const create = () =>
    Promise.resolve({
      id: createID,
      projectID: "project",
      directory: "/project",
      title: createID,
      time: { created: 1, updated: 2 },
      archived: false,
    });
  const harness: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: (target) => {
        sink = target;
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: create,
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "test" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: create,
    },
    capabilities: {
      sessionActions: {
        fork: create,
        rename: create,
        compact: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
    },
  };
  return {
    instances: new InstanceRegistry({ id, kind: "test" }, harness),
    get sink() {
      return sink;
    },
  };
}

function transport() {
  const wire: unknown[] = [];
  return {
    wire,
    broadcast: (frame: unknown) => wire.push(frame),
    content: (...frame: unknown[]) => wire.push(frame),
    publishHarness: () => wire.push("harness"),
    connection: (state: unknown) => wire.push(state),
  };
}

async function settings() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  return config;
}

test("one-owner snapshot patch and retention trace", async () => {
  const cfg = await settings(),
    index = new IndexStore(),
    host = publisher("host");
  const app = await startApplication(cfg, host.instances, cfg.state.path, {
    index,
  });
  try {
    const trace: unknown[] = [];
    index.listen((frame) => trace.push(frame));
    index.turnLoader = (id) => trace.push({ load: id });
    host.sink.indexReset([row(hostID), row(childID, hostID)]);
    trace.push(index.snapshot());
    host.sink.indexReset([row(childID, hostID)]);
    assert(index.get(hostID));
    const release = index.retainTurns(childID);
    const delta = digest(childID);
    host.sink.index!.applyDigest({
      ...delta,
      turns: { upsert: { turn: { state: "pending" } }, remove: [] },
    });
    trace.push(index.snapshot());
    assertEquals(Object.keys(index.get(childID)!.digest.turns), ["turn"]);
    release();
    assertEquals(index.get(childID)!.digest.turns, {});
    host.sink.indexRemove(childID);
    trace.push(index.snapshot());
    host.sink.index!.reset([row(hostID)]);
    trace.push(index.snapshot());
    console.log(`OWNERSHIP_TRACE ${JSON.stringify(trace)}`);
  } finally {
    await app.stop();
  }
});

test("catalog packets admit owned rows before publishing and fence retired writers", async () => {
  const cfg = await settings(), index = new IndexStore();
  const host = publisher("host"), other = publisher("other");
  const app = await startApplication(cfg, host.instances, cfg.state.path, {
    index,
  });
  try {
    await startInstance(
      other.instances.default,
      index,
      app.ownership,
      transport(),
    );
    host.sink.indexUpsert(row(hostID));
    const admitted: string[][] = [], published: string[] = [];
    index.observeCatalogAdmission((rows) => {
      assertEquals(index.get(childID), undefined);
      admitted.push(rows.map(({ id }) => id));
    });
    index.observe(({ id }) => {
      published.push(id);
      assertEquals(admitted, [[childID, parentID]]);
      other.instances.default.retirePublications();
    });
    other.sink.index!.upsertCatalog([
      { ...row(hostID), title: "collision" },
      row(otherID, hostID),
      row(childID, parentID),
      row(parentID),
    ]);
    assertEquals(admitted, [[childID, parentID]]);
    assertEquals(published, [childID]);
    assertEquals(index.get(hostID)?.title, hostID);
    assertEquals(index.get(otherID), undefined);
    assertEquals(index.get(parentID), undefined);
  } finally {
    try {
      await other.instances.default.stop();
    } finally {
      await app.stop();
    }
  }
});

test("duplicate publisher cannot write metadata, digest, removal, content or a cross-owner edge", async () => {
  const cfg = await settings(), index = new IndexStore();
  const host = publisher("host"),
    other = publisher("other"),
    wire = transport();
  const logs: string[] = [];
  const app = await startApplication(cfg, host.instances, cfg.state.path, {
    index,
    diagnostic: (_level, message) => logs.push(message),
  });
  try {
    await startInstance(other.instances.default, index, app.ownership, wire);
    host.sink.indexUpsert(row(hostID));
    const observed: string[] = [];
    index.observe((entry) => observed.push(entry.id));
    index.observeRemoval((id) => observed.push(id));
    const scoped = other.sink.index!;
    scoped.observeDigest((id) => observed.push(`digest:${id}`));
    scoped.observeTopology((id) => observed.push(`topology:${id}`));
    const before = JSON.stringify(index.snapshot());
    other.sink.indexUpsert({ ...row(hostID), title: "collision" });
    other.sink.indexReset([{ ...row(hostID), title: "reset collision" }]);
    scoped.upsertMetadata(row(hostID));
    assertEquals(scoped.applyDigest(digest(hostID, true)), false);
    other.sink.content(hostID, content);
    other.sink.indexRemove(hostID);
    scoped.remove(hostID);
    other.sink.indexUpsert(row(childID, hostID));
    assertEquals(JSON.stringify(index.snapshot()), before);
    assertEquals(index.descendants(hostID), new Set([hostID]));
    assertEquals(scoped.getMetadata(hostID), undefined);
    assertEquals(observed, []);
    assertEquals(wire.wire, []);
    assert(
      logs.some((line) => line.includes("host") && line.includes("other")),
    );

    // A child can arrive before its genuine parent, but the reserved edge
    // cannot later resolve against the wrong publisher's row.
    other.sink.indexUpsert(row(childID, parentID));
    host.sink.indexUpsert(row(parentID));
    assertEquals(index.get(parentID), undefined);
    other.sink.indexUpsert(row(parentID));
    assertEquals(index.ancestors(childID), [parentID]);
  } finally {
    await other.instances.default.stop();
    await app.stop();
  }
});

test("scoped replacement, iteration, stale updates and retired callbacks leave the other owner intact", async () => {
  const cfg = await settings(), index = new IndexStore();
  const host = publisher("host"),
    other = publisher("other"),
    wire = transport();
  const app = await startApplication(cfg, host.instances, cfg.state.path, {
    index,
  });
  try {
    await startInstance(other.instances.default, index, app.ownership, wire);
    host.sink.indexUpsert(row(hostID));
    other.sink.indexUpsert(row(otherID));
    const scoped = other.sink.index!;
    assertEquals([...scoped.values()].map(({ id }) => id), [otherID]);
    const stale = (id: string) => {
      const delta = digest(id);
      return scoped.applyDigest({
        ...delta,
        summary: { ...delta.summary, stale: true },
      });
    };
    assertEquals(stale(otherID), true);
    assertEquals(stale(hostID), false);
    assertEquals(index.get(otherID)?.digest.stale, true);
    other.sink.indexReset([]);
    assert(index.get(otherID), "metadata reset retains absent IDs");
    scoped.reset([]);
    assertEquals(index.snapshotEntries().map(({ id }) => id), [hostID]);
    other.sink.indexUpsert(row(otherID));
    const notices: string[] = [];
    scoped.observeTopology((id) => notices.push(id));
    await other.instances.default.stop();
    const before = JSON.stringify(index.snapshot());
    other.sink.indexUpsert(row(childID));
    other.sink.indexReset([row(childID)]);
    other.sink.indexRemove(otherID);
    other.sink.content(otherID, content);
    other.sink.invalidate({
      sessionID: otherID,
      version: { generation: 1, revision: 1 },
    });
    other.sink.connection("reconnecting");
    other.sink.bootstrapComplete();
    stale(otherID);
    scoped.reset([row(childID)]);
    assertEquals(scoped.snapshotEntries(), []);
    assertEquals(JSON.stringify(index.snapshot()), before);
    assertEquals(notices, []);
    assertEquals(wire.wire, []);
    const replacement = publisher("other");
    try {
      await startInstance(
        replacement.instances.default,
        index,
        app.ownership,
        wire,
      );
      replacement.sink.indexUpsert(row(childID));
      other.sink.indexRemove(childID);
      assert(index.get(childID));
    } finally {
      await replacement.instances.default.stop();
    }
  } finally {
    await other.instances.default.stop();
    await app.stop();
  }
});

test("upgraded user DB restores ownership after tombstone, eviction and restart", async () => {
  const cfg = await settings();
  const legacy = new OtkDb(cfg.state.path, [prefsMigrations], cfg.storage);
  const before = legacy.connection.prepare("SELECT * FROM otk_migrations")
    .all();
  legacy.close();
  const host = publisher("host");
  const app = await startApplication(cfg, host.instances, cfg.state.path);
  try {
    host.sink.indexUpsert(row(hostID));
    assertEquals(host.sink.index!.applyDigest(digest(hostID, true)), true);
    host.sink.indexRemove(hostID);
  } finally {
    await app.stop();
  }
  const next = publisher("other");
  const reopened = await startApplication(cfg, next.instances, cfg.state.path);
  try {
    next.sink.indexUpsert(row(hostID));
    assertEquals(reopened.index.get(hostID), undefined);
    const db = new OtkDb(cfg.state.path, [prefsMigrations], cfg.storage);
    try {
      assertEquals(
        db.connection.prepare(
          "SELECT * FROM otk_migrations WHERE feature = 'prefs'",
        ).all(),
        before,
      );
      const owners = db.connection.prepare(
        "SELECT session_id, instance_id, first_seen > 0 AS has_clock FROM session_owners",
      ).all();
      assertEquals(owners.map((item) => ({ ...item })), [{
        session_id: hostID,
        instance_id: "host",
        has_clock: 1,
      }]);
    } finally {
      db.close();
    }
  } finally {
    await reopened.stop();
  }
});

test("create and fork RPCs cannot publish a duplicate result or use a foreign parent", async () => {
  const cfg = await settings();
  const initial = publisher("host"), rogue = publisher("other", hostID);
  // Reserve a persisted ID without any retained index row in the successor.
  const app = await startApplication(cfg, initial.instances, cfg.state.path);
  initial.sink.indexUpsert(row(hostID));
  await app.stop();
  const next = await startApplication(cfg, rogue.instances, cfg.state.path);
  try {
    const rpc = next.connections.rpc;
    await assertRejects(() =>
      rpc.dispatch("session.create", { directory: "/project" })
    );
    await assertRejects(() =>
      rpc.dispatch("session.create", {
        directory: "/project",
        parentID: hostID,
      })
    );
    await assertRejects(() =>
      rpc.dispatch("session.fork", { sessionID: otherID })
    );
    await assertRejects(() =>
      rpc.dispatch("session.fork", { sessionID: hostID })
    );
    assertEquals(next.index.snapshotEntries(), []);
  } finally {
    await next.stop();
  }
});
