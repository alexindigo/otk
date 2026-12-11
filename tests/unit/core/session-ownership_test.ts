// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness, HarnessSink, ProjectSeed } from "@otk/harness";
import {
  archiveEntityID,
  type DigestIndexDelta,
  entityKey,
  type SessionMetadata,
} from "@otk/protocol";
import { HeldTranscripts, OtkDb, prefsMigrations, WalReader } from "@otk/store";
import { startApplication } from "../../../application.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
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
    transcriptInvalidated: (...frame: unknown[]) => wire.push(frame),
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

/** A producer can enqueue several callbacks; no consumer reads their result
 * before the callback tail has joined the writer. */
async function acknowledged(sink: HarnessSink): Promise<void> {
  assert(sink.joinPublication);
  await sink.joinPublication(() => true);
}

test("admitted transcript content is durable before fanout, even without recipients", async () => {
  const host = publisher("host");
  const config = await settings();
  const app = await startApplication(config, host.instances, config.state.path);
  const reader = new WalReader(config.state.path, config.storage.busyms);
  try {
    const key = { instanceID: "host", sessionID: hostID };
    const held = new HeldTranscripts(reader.queries);
    const message = {
      id: "prompt",
      sessionID: hostID,
      role: "user" as const,
      time: { created: 123 },
      parts: [],
    };
    const fanout = app.connections.content.bind(app.connections);
    let writes = 0;
    app.connections.content = (...args) => {
      assertEquals(held.read(key).map(({ body }) => JSON.parse(body)), [
        message,
      ]);
      writes++;
      fanout(...args);
    };
    host.sink.content(hostID, { op: "message.upsert", message });
    await acknowledged(host.sink);
    assertEquals(writes, 1);
  } finally {
    reader.close();
    await app.stop();
  }
});

test("offscreen native transcript mutations update only held content without fanout", async () => {
  const host = publisher("host");
  const config = await settings();
  const app = await startApplication(config, host.instances, config.state.path);
  const reader = new WalReader(config.state.path, config.storage.busyms);
  try {
    const key = { instanceID: "host", sessionID: hostID };
    const held = new HeldTranscripts(reader.queries);
    const bodies = () => held.read(key).map(({ body }) => JSON.parse(body));
    const record = {
      id: "held",
      sessionID: hostID,
      role: "user" as const,
      time: { created: 123 },
      parts: [],
    };
    host.sink.content(hostID, { op: "message.upsert", message: record });
    await acknowledged(host.sink);
    app.connections.content = () => {
      throw new Error("Storage-only mutation was fanned out");
    };
    const edit = { ...record, time: { created: 124 } };
    host.sink.heldContent?.(hostID, { op: "message.upsert", message: edit });
    await acknowledged(host.sink);
    assertEquals(bodies(), [edit]);
    host.sink.heldContent?.(hostID, {
      op: "message.upsert",
      message: { ...record, id: "unheld" },
    });
    await acknowledged(host.sink);
    assertEquals(bodies(), [edit]);
    host.sink.heldContent?.(hostID, {
      op: "message.remove",
      messageID: edit.id,
    });
    await acknowledged(host.sink);
    assertEquals(bodies(), []);
  } finally {
    reader.close();
    await app.stop();
  }
});

test("native transcript repair invalidates only the affected held records", async () => {
  const host = publisher("host");
  const config = await settings();
  const app = await startApplication(config, host.instances, config.state.path);
  const reader = new WalReader(config.state.path, config.storage.busyms);
  try {
    const key = { instanceID: "host", sessionID: hostID };
    const held = new HeldTranscripts(reader.queries);
    const ids = () => held.read(key).map(({ id }) => id);
    for (const [created, id] of ["one", "two", "three"].entries()) {
      host.sink.content(hostID, {
        op: "message.upsert",
        message: {
          id,
          sessionID: hostID,
          role: "user",
          time: { created },
          parts: [],
        },
      });
    }
    host.sink.heldRepair?.(hostID, { kind: "message", messageID: "two" });
    await acknowledged(host.sink);
    assertEquals(ids(), ["one", "three"]);
    host.sink.heldRepair?.(hostID, { kind: "revert", boundaryID: "three" });
    await acknowledged(host.sink);
    assertEquals(ids(), ["one"]);
    host.sink.heldRepair?.(hostID, { kind: "revert", boundaryID: "missing" });
    await acknowledged(host.sink);
    assertEquals(ids(), []);
  } finally {
    reader.close();
    await app.stop();
  }
});

function projectSeed(
  directory: string,
  name: string,
  source = "native-db",
): ProjectSeed {
  return {
    directory,
    authority: "current",
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 3,
    presentation: { id: "project", name },
    nativeProject: { topology: directory, updated: 1 },
    identities: [{
      source,
      repoID: "project",
      canonicalRoot: directory,
      inventory: [{ directory, kind: "checkout" }],
    }],
  };
}

function projectPair(
  name: string,
  run: (a: HarnessSink, b: HarnessSink, inbox: InboxFeature) => Promise<void>,
) {
  test(name, async () => {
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
      const inbox = app.connections.sources.find((s): s is InboxFeature =>
        s instanceof InboxFeature
      )!;
      await run(host.sink, other.sink, inbox);
    } finally {
      await other.instances.default.stop();
      await app.stop();
    }
  });
}

projectPair(
  "instance project metadata and checkout boundaries do not follow a colliding native ID",
  async (host, other, inbox) => {
    await host.projectSeeds!([projectSeed("/project", "Host")]);
    await other.projectSeeds!([projectSeed("/project/nested", "Other")]);
    host.indexUpsert({ ...row(hostID), directory: "/project/nested/host" });
    other.indexUpsert({ ...row(otherID), directory: "/project/nested/other" });
    await Promise.all([acknowledged(host), acknowledged(other)]);
    await inbox.joinAcknowledgedObservations();
    assertEquals(
      host.projectMetadata!({
        presentation: { id: "project", name: "Updated" },
        topology: "/project",
        updated: 2,
      }, "event"),
      true,
    );
    assertEquals(
      inbox.summaries.values.get("/project")?.presentation?.name,
      "Updated",
    );
    assertEquals(
      inbox.summaries.values.get("/project/nested")?.presentation?.name,
      "Other",
    );
    assertEquals(
      inbox.index.hierarchy.node(hostID)?.projectDirectory,
      "/project",
    );
    assertEquals(
      inbox.index.hierarchy.node(otherID)?.projectDirectory,
      "/project/nested",
    );
    const order = inbox.projectOrder.frame(inbox.user).projects;
    assert(
      order.some(({ directories }) =>
        directories.includes("/project") &&
        !directories.includes("/project/nested")
      ),
    );
    assert(
      order.some(({ directories }) =>
        directories.includes("/project/nested") &&
        !directories.includes("/project")
      ),
    );
  },
);

projectPair(
  "shared checkout aggregates counts and survives a single contributor disconnect",
  async (host, other, inbox) => {
    host.projectAuthority!("current");
    other.projectAuthority!("current");
    await host.projectSeeds!([projectSeed("/project", "Host", "retired-db")]);
    await other.projectSeeds!([projectSeed("/project", "Other")]);
    await host.projectSeeds!([
      projectSeed("/project", "Host", "replacement-db"),
    ]);
    const get = () => inbox.summaries.values.get("/project")!;
    assertEquals(get().memberships?.map(({ source }) => source).sort(), [
      "native-db",
      "replacement-db",
    ]);
    assertEquals(get().sessionCount, 2);
    const restored = new ProjectIdentity(inbox.stores.checkouts, "host");
    assertEquals(
      restored.memberships("/project").map(({ source }) => source).sort(),
      ["native-db", "replacement-db"],
    );
    const seed = projectSeed("/project", "Other");
    await other.projectSeeds!([{
      ...seed,
      identities: [{
        ...seed.identities![0],
        repository: {
          checkout: "/project",
          root: "/project",
          present: false,
          evidence: "worktree-metadata",
        },
      }],
    }]);
    assertEquals(get().availability, "present");
    assertEquals(get().archived, false);
    host.indexUpsert({
      ...row(hostID),
      activity: { work: { fresh: true, keys: ["run"] } },
    });
    other.indexUpsert({
      ...row(otherID),
      activity: { inputs: { fresh: true, keys: ["input"] } },
    });
    await Promise.all([acknowledged(host), acknowledged(other)]);
    await inbox.joinAcknowledgedObservations();
    assertEquals(get().status, "blocked");
    other.connection("reconnecting");
    assertEquals(get().authority, "current");
    assertEquals(get().status, "working");
    assertEquals(
      inbox.states.get(entityKey("project", "/project"))?.state,
      get().status,
    );
    other.projectAuthority!("current");
    host.connection("reconnecting");
    assertEquals(get().authority, "current");
    assertEquals(get().status, "blocked");
    assertEquals(
      inbox.states.get(entityKey("session", otherID))?.state,
      "blocked",
    );
  },
);

projectPair(
  "a disconnected checkout does not stale another instance at the same remote project",
  async (host, other, inbox) => {
    const remote = {
      key: "remote:https://github.com/otk/project",
      owner: "otk",
    };
    const clone = (directory: string) => {
      const seed = projectSeed(directory, directory);
      return {
        ...seed,
        identities: [{
          ...seed.identities![0],
          repository: {
            checkout: directory,
            root: directory,
            present: true,
            evidence: "git" as const,
            remote,
          },
        }],
      };
    };
    host.projectAuthority!("current");
    other.projectAuthority!("current");
    await host.projectSeeds!([clone("/one")]);
    await other.projectSeeds!([clone("/two")]);
    assertEquals(
      inbox.summaries.values.get("/two")?.topology?.canonicalRoot,
      "/one",
    );
    other.connection("reconnecting");
    assertEquals(inbox.summaries.values.get("/two")?.authority, "stale");
    assertEquals(inbox.summaries.values.get("/one")?.authority, "current");
  },
);

projectPair(
  "removed worktrees with equal native IDs have distinct archives",
  async (host, other, inbox) => {
    const archived = async (sink: HarnessSink, root: string, id: string) => {
      const directory = `${root}.old`;
      const seed = projectSeed(root, root);
      await sink.projectSeeds!([seed, {
        ...seed,
        directory,
        identities: [{
          ...seed.identities![0],
          recordedRoot: directory,
          repository: {
            checkout: directory,
            root,
            present: false,
            evidence: "worktree-metadata",
          },
        }],
      }]);
      sink.indexUpsert({
        ...row(id),
        directory,
        activity: { terminal: 7, outcome: "succeeded" },
      });
      await acknowledged(sink);
      await inbox.joinAcknowledgedObservations();
    };
    await archived(host, "/first", hostID);
    await archived(other, "/second", otherID);
    const first = inbox.summaries.values.get("/first.old")!;
    const second = inbox.summaries.values.get("/second.old")!;
    assertEquals(first.archived, true);
    assertEquals(second.archived, true);
    const archive = (summary: typeof first) =>
      inbox.states.get(entityKey("archive", archiveEntityID(summary)));
    assertEquals(archive(first)?.counts.unseen, 1);
    assertEquals(archive(second)?.counts.unseen, 1);
    assert(archive(first)?.id !== archive(second)?.id);
  },
);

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
    await acknowledged(host.sink);
    trace.push(index.snapshot());
    host.sink.indexReset([row(childID, hostID)]);
    await acknowledged(host.sink);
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
    await acknowledged(host.sink);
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
    await acknowledged(host.sink);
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
    await other.sink.index!.publishAcknowledgedCatalog!(
      [
        { ...row(hostID), title: "collision" },
        row(otherID, hostID),
        row(childID, parentID),
        row(parentID),
      ],
      undefined,
      () => true,
    );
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
    await acknowledged(host.sink);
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
    await acknowledged(other.sink);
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
    await acknowledged(other.sink);
    host.sink.indexUpsert(row(parentID));
    await acknowledged(host.sink);
    assertEquals(index.get(parentID), undefined);
    other.sink.indexUpsert(row(parentID));
    await acknowledged(other.sink);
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
    await Promise.all([acknowledged(host.sink), acknowledged(other.sink)]);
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
    await acknowledged(other.sink);
    assert(index.get(otherID), "metadata reset retains absent IDs");
    scoped.reset([]);
    assertEquals(index.snapshotEntries().map(({ id }) => id), [hostID]);
    other.sink.indexUpsert(row(otherID));
    await acknowledged(other.sink);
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
      await acknowledged(replacement.sink);
      await acknowledged(other.sink);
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
    await acknowledged(host.sink);
    assertEquals(
      await host.sink.index!.applyDigest(digest(hostID, true)),
      true,
    );
    host.sink.indexRemove(hostID);
    await acknowledged(host.sink);
  } finally {
    await app.stop();
  }
  const next = publisher("other");
  const reopened = await startApplication(cfg, next.instances, cfg.state.path);
  try {
    next.sink.indexUpsert(row(hostID));
    await acknowledged(next.sink);
    assertEquals(reopened.index.get(hostID), undefined);
    const db = new WalReader(cfg.state.path, cfg.storage.busyms);
    try {
      assertEquals(
        db.queries.all(
          "SELECT * FROM otk_migrations WHERE feature = 'prefs'",
        ),
        before,
      );
      const owners = db.queries.all(
        "SELECT session_id, instance_id, first_seen > 0 AS has_clock FROM session_owners",
      );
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
  await acknowledged(initial.sink);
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
