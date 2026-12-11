// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Capabilities, HarnessSink } from "@otk/harness";
import {
  type DigestIndexDelta,
  entityKey,
  type ServerFrame,
  type SessionMetadata,
} from "@otk/protocol";
import { InstanceRegistry } from "../../core/instances.ts";
import { test } from "../support/resources.ts";
import { fixture } from "../support/config.ts";
import { coreBackendFixture } from "../support/core-backend.ts";
import { WsClient } from "../support/ws-client.ts";
import { waitFor } from "../support/opencode.ts";
import { createInbox, Rpc } from "@otk/client";

async function viewLeaseFixture(capabilities?: Capabilities) {
  let sink: HarnessSink | undefined;
  const app = await coreBackendFixture(
    await fixture(),
    capabilities,
    "tstv1-core",
    {
      instances(backend) {
        const start = backend.core.start.bind(backend.core);
        backend.core.start = (input) => {
          sink = input;
          return start(input);
        };
        return InstanceRegistry.standalone(backend);
      },
    },
  );
  const publisher = sink, index = publisher?.index;
  if (
    !publisher?.joinPublication || !index?.publishAcknowledgedCatalog ||
    !index.publishDigest
  ) {
    throw new Error(
      "View lease fixture needs the acknowledged native publisher",
    );
  }
  const erase = publisher.indexRemove.bind(publisher);
  const join = publisher.joinPublication.bind(publisher);
  const catalog = index.publishAcknowledgedCatalog.bind(index);
  const digest = index.publishDigest.bind(index);
  const current = () => true;
  async function publishCatalog(rows: SessionMetadata[]) {
    // Bulk catalog rows share ownership/rank admission and join lifetime writes.
    const packetSize = 128;
    for (let at = 0; at < rows.length; at += packetSize) {
      await catalog(rows.slice(at, at + packetSize), undefined, current);
    }
  }
  async function remove(id: string) {
    await erase(id);
    await join(current);
  }
  function publishDigest(delta: DigestIndexDelta) {
    return digest(delta, current);
  }
  return { ...app, publishCatalog, publishDigest, remove };
}

test("@load @attention attention leases contain only pending user requests and routing metadata when unrelated population doubles", async () => {
  const permission = {
    id: "ask",
    sessionID: "tstv1-pending",
    kind: "bash",
    title: "Approve command",
    patterns: ["true"],
    alwaysPatterns: [],
    time: 1,
    detail: { kind: "bash" as const, command: "true" },
  };
  const question = {
    id: "question",
    sessionID: "tstv1-pending",
    questions: [{
      text: "Continue?",
      options: [],
      multiple: false,
      custom: true,
    }],
  };
  let pending = true;
  const app = await viewLeaseFixture({
    permissions: {
      listPermissions: () => Promise.resolve(pending ? [permission] : []),
      replyPermission: () => Promise.resolve(),
    },
    questions: {
      listQuestions: () => Promise.resolve(pending ? [question] : []),
      answerQuestion: () => Promise.resolve(),
    },
  });
  const client = new WsClient(app.url);
  try {
    const seed = app.app.index.get("tstv1-core")!;
    const parent = {
      ...seed,
      id: "tstv1-route",
      directory: "/pending-project",
      title: "Pending parent",
      status: "busy" as const,
    };
    const child = {
      ...parent,
      id: permission.sessionID,
      parentID: parent.id,
      attention: { ...seed.attention, permissions: 1, questions: 1 },
      activity: {
        ...seed.activity,
        permissions: { keys: [permission.id], fresh: true },
        inputs: { keys: [question.id], fresh: true },
      },
    };
    await app.publishSessions(parent, child);
    const grow = (count: number) =>
      app.publishCatalog(
        Array.from({ length: count }, (_, n): SessionMetadata => ({
          ...seed,
          id: `tstv1-other-${n}`,
          directory: `/discovered/${n % 130}`,
          status: n % 2 ? "busy" : "idle",
        })),
      );
    await grow(4000);
    await client.connect();
    const first = await client.wait((f) => f.t === "index.snapshot");
    assert(first.t === "index.snapshot");
    assertEquals(
      first.entries.map((e) => e.id).sort(),
      [child.id, parent.id].sort(),
    );
    for (const entry of first.entries) {
      assertEquals(entry.digest, {
        state: "digesting",
        revision: 0,
        turns: {},
      });
      assertEquals(entry.status, "idle");
      assertEquals(entry.timeUpdated, 0);
    }
    assertEquals(
      await client.rpc("permission.list", { sessionID: parent.id }),
      [permission],
    );
    assertEquals(await client.rpc("question.list", { sessionID: parent.id }), [
      question,
    ]);
    const at = client.frames.length;
    await grow(8000);
    await app.publishDigest({
      id: child.id,
      revision: 1,
      summary: { state: "ready", revision: 1, messageCount: 999 },
      turns: { upsert: {}, remove: [] },
      deleted: null,
    });
    await client.rpc("prefs.get", {});
    assertEquals(
      client.frames.slice(at).filter((f) => f.t === "index.patch"),
      [],
    );
    client.send({ t: "resnapshot" });
    await waitFor(
      () => client.frames.filter((f) => f.t === "index.snapshot").length,
      (n) => n === 2,
    );
    const second = client.frames.filter((f) => f.t === "index.snapshot")[1];
    assert(second.t === "index.snapshot");
    assertEquals(second.entries, first.entries);
    pending = false;
    await app.publishSessions({
      ...child,
      attention: seed.attention,
      activity: seed.activity,
    });
    await client.wait((f) =>
      f.t === "index.patch" &&
      f.ops.filter((op) => op.op === "evict").length === 2
    );
    console.info("P4 ATTENTION", {
      unrelated: [4000, 8000],
      pending: 2,
      entries: [2, 2],
      frames: [1, 1],
      releasedEntries: 2,
    });
  } finally {
    await client.close();
    await app.app.stop();
  }
});

test("project and visible-row acquisition scopes inbox marks, policies and retained task membership", async () => {
  const app = await viewLeaseFixture({
    permissions: {
      listPermissions: () => Promise.resolve([]),
      replyPermission: () => Promise.resolve(),
    },
  });
  const control = new WsClient(app.url), client = new WsClient(app.url);
  try {
    const seed = app.app.index.get("tstv1-core")!;
    const other = { ...seed, id: "tstv1-other", directory: "/another-project" };
    const row = { ...seed, id: "tstv1-visible-row" };
    await app.publishSessions(other, row);
    app.app.backend.core.identities = (ids) =>
      Promise.resolve(ids.flatMap((id) => {
        const value = app.app.index.getMetadata(id);
        return value ? [value] : [];
      }));
    await control.connect();
    const task = await control.rpc<{ id: string }>("tasks.create", {
      directory: other.directory,
      name: "Other task",
      sessions: [other.id],
    });
    await control.rpc("sessions.seen", { sessionID: other.id, terminal: 0 });
    await control.rpc("permission.auto", {
      sessionID: other.id,
      enabled: true,
    });
    client.lease({
      directory: seed.directory,
      selected: seed.id,
      crumbs: [],
      rows: [],
    });
    await client.connect();
    const baseline = await client.rpc<
      { inbox: import("@otk/protocol").InboxSnapshot }
    >("inbox.get", {});
    assertEquals(baseline.inbox.tasks, []);
    assertEquals(baseline.inbox.seen, {});
    const policies = await client.wait((frame) => frame.t === "approvals");
    assert(policies.t === "approvals");
    assertEquals(policies.approvals.enabled, []);
    await control.rpc("frecency.bump", {
      sessionID: other.id,
      path: "other-project-private.txt",
    });
    await client.rpc("prefs.get", {});
    assertEquals(
      client.frames.filter((frame) => frame.t === "frecency.patch"),
      [],
    );
    assert(
      !client.frames.some((frame) =>
        frame.t === "index.snapshot" &&
        frame.entries.some((e) => e.id === row.id)
      ),
    );
    client.lease({
      directory: seed.directory,
      selected: seed.id,
      crumbs: [],
      rows: [row.id],
    });
    await client.wait((frame) =>
      frame.t === "index.patch" &&
      frame.ops.some((op) => op.op === "upsert" && op.entry.id === row.id)
    );
    client.lease({
      directory: other.directory,
      selected: other.id,
      crumbs: [],
      rows: [],
    });
    await client.wait((frame) =>
      frame.t === "index.patch" &&
      frame.ops.some((op) => op.op === "evict" && op.id === row.id)
    );
    await waitFor(
      () =>
        client.frames.filter((frame) => frame.t === "inbox.snapshot")
          .some((frame) =>
            frame.t === "inbox.snapshot" &&
            frame.inbox.tasks.some((value) => value.id === task.id)
          ),
      Boolean,
    );
    const acquired = await client.rpc<
      { inbox: import("@otk/protocol").InboxSnapshot }
    >("inbox.get", {});
    assertEquals(acquired.inbox.tasks.map((value) => value.id), [task.id]);
    assertEquals(acquired.inbox.seen[other.id], 0);
    await client.wait((frame) =>
      frame.t === "approvals" && frame.approvals.enabled.includes(other.id)
    );
    client.lease({
      directory: seed.directory,
      selected: seed.id,
      crumbs: [],
      rows: [],
    });
    await client.rpc("prefs.get", {});
    assertEquals(
      (await control.rpc<{ id: string }[]>("tasks.list", {
        directory: other.directory,
      }))[0].id,
      task.id,
    );
  } finally {
    await client.close();
    await control.close();
    await app.app.stop();
  }
});

test("history-only view demand admits metadata without admitting ancestry or turn bodies", async () => {
  const app = await viewLeaseFixture();
  const client = new WsClient(app.url);
  try {
    const parent = app.app.index.get("tstv1-core")!;
    const neighbor = {
      ...parent,
      id: "tstv1-history-neighbor",
      parentID: parent.id,
    };
    await app.publishSessions(neighbor);
    await client.connect();
    await client.wait((frame) => frame.t === "index.snapshot");
    client.send({
      t: "view",
      epoch: 1,
      crumbs: [],
      rows: [],
      historyNeighbors: [neighbor.id],
    });
    const patch = await client.wait((frame) =>
      frame.t === "index.patch" && frame.epoch === 1
    );
    assert(patch.t === "index.patch");
    assertEquals(
      patch.ops.map((op) => op.op === "upsert" ? op.entry.id : op.id),
      [neighbor.id],
    );
    const admitted = patch.ops[0];
    assert(admitted.op === "upsert");
    assertEquals(admitted.entry.digest.turns, {});
    client.send({
      t: "view",
      epoch: 2,
      crumbs: [],
      rows: [],
      historyNeighbors: [],
    });
    const eviction = await client.wait((frame) =>
      frame.t === "index.patch" && frame.epoch === 2
    );
    assert(eviction.t === "index.patch");
    assertEquals(eviction.ops, [{ op: "evict", id: neighbor.id }]);
  } finally {
    await client.close();
    await app.app.stop();
  }
});

test("@load @transport view leases exclude unrelated sessions and fence replacements", async () => {
  const app = await viewLeaseFixture();
  const client = new WsClient(app.url);
  try {
    const seed = app.app.index.get("tstv1-core")!;
    const unrelated = (n: number, timeUpdated = seed.timeUpdated) => ({
      ...seed,
      id: `tstv1-unrelated-${n}`,
      directory: `/discovered/${n % 130}`,
      timeUpdated,
    });
    await app.publishCatalog(
      Array.from({ length: 4000 }, (_, n) => unrelated(n)),
    );
    await client.connect();
    await client.wait((f) => f.t === "index.snapshot");
    assertEquals(
      client.frames.filter((f) => f.t === "index.snapshot")
        .flatMap((f) => f.t === "index.snapshot" ? f.entries : []),
      [],
    );
    client.send({
      t: "view",
      epoch: 1,
      directory: seed.directory,
      selected: seed.id,
      crumbs: [],
      rows: [],
    });
    await client.wait((f) =>
      f.t === "index.patch" &&
      f.ops.some((op) => op.op === "upsert" && op.entry.id === seed.id)
    );
    client.send({ t: "resnapshot" });
    const small = await client.wait((f) =>
      f.t === "index.snapshot" && f.entries.some((e) => e.id === seed.id)
    );
    assert(small.t === "index.snapshot");
    assertEquals(small.entries.map((e) => e.id), [seed.id]);
    const ids = (frames: ServerFrame[]) =>
      frames.flatMap((f) =>
        f.t === "index.snapshot"
          ? f.entries.map((e) => e.id)
          : f.t === "index.patch"
          ? f.ops.map((op) => op.op === "upsert" ? op.entry.id : op.id)
          : []
      );
    const before = client.frames.length;
    await app.publishCatalog(
      Array.from({ length: 8000 }, (_, n) => unrelated(n, 2)),
    );
    await app.publishSessions({ ...seed, title: "Leased change" });
    await client.wait((f) =>
      f.t === "index.patch" &&
      f.ops.some((op) =>
        op.op === "upsert" && op.entry.title === "Leased change"
      )
    );
    assertEquals(ids(client.frames.slice(before)), [seed.id]);
    client.send({ t: "resnapshot" });
    const large = await client.wait((f) =>
      f.t === "index.snapshot" &&
      f.entries.some((e) => e.title === "Leased change")
    );
    assert(large.t === "index.snapshot");
    assertEquals(
      large.entries.map((e) => e.id),
      small.entries.map((e) => e.id),
    );
    // A full publication minute, with fixed demand and a doubled unrelated
    // population. Each half has exactly 30 leased updates, zero unrelated IDs.
    const halves: number[][] = [[], []];
    for (let second = 0; second < 60; second++) {
      const at = client.frames.length;
      await app.publishSessions(
        unrelated(second, second + 3),
        { ...seed, title: `Minute ${second}`, timeUpdated: second + 3 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const published = ids(client.frames.slice(at));
      assertEquals(published, [seed.id]);
      halves[second < 30 ? 0 : 1].push(published.length);
    }
    assertEquals(halves[0], halves[1]);
    const inbox = await client.rpc<
      { inbox: import("@otk/protocol").InboxSnapshot }
    >("inbox.get", {});
    assertEquals(Object.keys(inbox.inbox.summaries ?? {}).length, 131);
    assertEquals(inbox.inbox.tasks, []);
    assertEquals(inbox.inbox.seen, {});
    assertEquals(inbox.inbox.finishes, {});
    console.info("P4 PUBLICATION", {
      discovered: 130,
      unrelated: [4000, 8000],
      leasedEntries: 1,
      minuteIndexEntries: 60,
      summaries: 131,
    });
    client.send({ t: "view", epoch: 2, crumbs: [], rows: [] });
    await client.wait((f) =>
      f.t === "index.patch" &&
      f.ops.some((op) => op.op === "evict" && op.id === seed.id)
    );
    client.send({
      t: "view",
      epoch: 1,
      selected: seed.id,
      crumbs: [],
      rows: [],
    });
    await app.publishSessions({ ...seed, title: "Must stay evicted" });
    await client.rpc("prefs.get", {});
    assert(
      !client.frames.some((f) =>
        f.t === "index.patch" &&
        f.ops.some((op) =>
          op.op === "upsert" && op.entry.title === "Must stay evicted"
        )
      ),
    );
  } finally {
    await client.close();
    await app.app.stop();
  }
});

test("a delivered failed helper is excluded from out-of-view transcript admission (D81/D82)", async () => {
  const app = await viewLeaseFixture();
  const client = new WsClient(app.url);
  try {
    const seed = app.app.index.getMetadata("tstv1-core")!;
    const parent = { ...seed, id: "tstv1-retention-parent" };
    const child = {
      ...seed,
      id: "tstv1-retention-child",
      parentID: parent.id,
      activity: { terminal: 70, outcome: "failed" as const },
    };
    await app.publishSessions(parent, {
      ...child,
      activity: {
        ...child.activity,
        delivered: { parentID: parent.id, receipt: "matched", terminal: 70 },
      },
    });
    await client.connect();
    const before = await client.wait((frame) => frame.t === "inbox.snapshot");
    assert(before.t === "inbox.snapshot");
    assertEquals(
      before.inbox.entities?.[entityKey("session", child.id)],
      undefined,
    );
  } finally {
    await client.close();
    await app.app.stop();
  }
});

test("out-of-view supervised sessions share the scoped inbox revision without leasing index or marks", async () => {
  const app = await viewLeaseFixture();
  const client = new WsClient(app.url);
  const rpc = new Rpc(() => {}), inbox = createInbox(rpc);
  const receive = (data: { toString(): string }) =>
    inbox.receive(JSON.parse(data.toString()));
  client.ws.on("message", receive);
  try {
    const seed = app.app.index.getMetadata("tstv1-core")!;
    const work = {
      ...seed,
      id: "tstv1-supervised-away",
      directory: "/supervised-away",
      activity: { work: { fresh: true, keys: ["run"] } },
    };
    const key = entityKey("session", work.id);
    await app.publishSessions(work);
    app.app.backend.core.identities = (ids) =>
      Promise.resolve(ids.flatMap((id) => app.app.index.getMetadata(id) ?? []));
    await client.connect();
    await client.wait((frame) => frame.t === "inbox.snapshot");
    assertEquals(inbox.entities.get(key)?.state, "working");
    assertEquals(inbox.entities.get(key)?.composerLink, undefined);

    const finished = {
      ...work,
      activity: {
        work: { fresh: true, keys: [] },
        terminal: 900,
        outcome: "succeeded" as const,
        terminalOrigin: "live" as const,
      },
    };
    await app.publishSessions(finished);
    await waitFor(
      () => inbox.entities.get(key)?.state,
      (s) => s === "finished",
    );
    assertEquals(inbox.entities.get(key)?.terminalOrigin, "live");
    assertEquals(inbox.state.inbox.finishes[work.id], undefined);
    await client.rpc("sessions.seen", { sessionID: work.id, terminal: 900 });
    await waitFor(() => inbox.entities.get(key), (s) => s === undefined);
    assertEquals(inbox.state.inbox.seen[work.id], undefined);

    await app.publishSessions({
      ...work,
      activity: { ...finished.activity, ...work.activity },
    });
    await waitFor(() => inbox.entities.get(key)?.state, (s) => s === "working");
    await app.remove(work.id);
    await waitFor(() => inbox.entities.get(key), (s) => s === undefined);
    assert(
      !client.frames.some((frame) =>
        frame.t === "index.snapshot" &&
          frame.entries.some((e) => e.id === work.id) ||
        frame.t === "index.patch" &&
          frame.ops.some((op) => op.op === "upsert" && op.entry.id === work.id)
      ),
    );
    assertEquals(
      client.frames.flatMap((frame) =>
        frame.t === "inbox.patch"
          ? frame.ops.filter((op) =>
            op.op === "entity.remove" && op.key === key
          )
          : []
      ).length,
      2,
    );
  } finally {
    client.ws.off("message", receive);
    inbox.stop();
    rpc.close();
    await client.close();
    await app.app.stop();
  }
});

for (const admission of ["attention", "task"]) {
  test(`late index admission through ${admission} replays known facts without a later mutation or recovery`, async () => {
    const app = await viewLeaseFixture();
    const recovery: unknown[] = [];
    const client = new WsClient(app.url),
      rpc = new Rpc((frame) => recovery.push(frame)),
      consumer = createInbox(rpc);
    const stateOf = (id: string) =>
      consumer.entities.get(entityKey("session", id));
    const send = client.send.bind(client), held: unknown[] = [];
    let hold = true;
    client.send = (frame) => {
      if (hold && (frame as { t?: string }).t === "index.applied") {
        held.push(frame);
      } else send(frame);
    };
    const receive = (data: { toString(): string }) =>
      consumer.receive(JSON.parse(data.toString()));
    client.ws.on("message", receive);
    try {
      const seed = app.app.index.getMetadata("tstv1-core")!;
      const child = {
        ...seed,
        id: "tstv1-late-known",
        title: "Late known facts",
        status: "idle" as const,
        activity: {
          terminal: 0,
          work: { keys: [], fresh: true },
          inputs: { keys: [], fresh: true },
          permissions: { keys: [], fresh: true },
        },
      };
      const unrelated = {
        ...child,
        id: "tstv1-unrelated-known",
        directory: "/outside-scope",
        activity: {
          ...child.activity,
          terminal: 200,
          inputs: { keys: ["unrelated-question"], fresh: true },
        },
      };
      await app.publishSessions(child, unrelated);
      app.app.backend.core.identities = (ids) =>
        Promise.resolve(
          ids.flatMap((id) => app.app.index.getMetadata(id) ?? []),
        );
      await client.connect(seed.directory, seed.id);
      await client.wait((frame) => frame.t === "inbox.snapshot");
      assert(held.length > 0, "the initial index chunk must still own credit");
      assertEquals(stateOf(child.id), undefined);
      const active = {
        ...child,
        activity: {
          ...child.activity,
          terminal: 100,
          inputs: {
            keys: admission === "attention" ? ["known-question"] : [],
            fresh: true,
          },
        },
      };
      await app.publishSessions(active);
      await client.rpc("sessions.seen", { sessionID: child.id, terminal: 100 });
      await client.rpc("prefs.get", {});
      assertEquals(
        client.frames.some((frame) =>
          frame.t === "index.patch" &&
          frame.ops.some((op) => op.op === "upsert" && op.entry.id === child.id)
        ),
        false,
      );
      hold = false;
      for (const frame of held.splice(0)) send(frame);
      if (admission === "task") {
        await client.rpc("tasks.create", {
          directory: child.directory,
          name: "Known session task",
          sessions: [child.id],
        });
      }
      await client.wait((frame) =>
        frame.t === "index.patch" &&
        frame.ops.some((op) => op.op === "upsert" && op.entry.id === child.id)
      );
      await client.rpc("prefs.get", {});
      assertEquals(consumer.state.inbox.finishes[child.id], 100);
      assertEquals(consumer.state.inbox.seen[child.id], 100);
      const state = stateOf(child.id);
      assertEquals({
        state: state?.state,
        terminal: state?.terminal,
        unseen: state ? state.counts.unseen > 0 : undefined,
      }, {
        state: admission === "attention" ? "blocked" : "none",
        terminal: 100,
        unseen: false,
      });
      if (admission === "task") {
        assertEquals(
          consumer.state.inbox.tasks.some((task) =>
            task.sessions.includes(child.id)
          ),
          true,
        );
      }
      assertEquals(consumer.state.inbox.finishes[unrelated.id], undefined);
      // D82 delivers the canonical verdict, not its out-of-scope index/marks.
      assertEquals(stateOf(unrelated.id)?.state, "blocked");
      const at = client.frames.length;
      await app.publishSessions({
        ...active,
        title: "Same known facts, changed title",
      });
      await client.wait((frame) =>
        frame.t === "index.patch" &&
        frame.ops.some((op) =>
          op.op === "upsert" &&
          op.entry.title === "Same known facts, changed title"
        )
      );
      await client.rpc("prefs.get", {});
      assertEquals(
        client.frames.slice(at).flatMap((frame) =>
          frame.t === "inbox.patch"
            ? frame.ops.filter((op) =>
              ("sessionID" in op && op.sessionID === child.id) ||
              (op.op === "entity.upsert" && op.value.kind === "session" &&
                op.value.id === child.id) ||
              (op.op === "entity.remove" &&
                op.key === entityKey("session", child.id))
            )
            : []
        ),
        [],
        "unchanged admitted facts must not replay twice",
      );
      let revision = 0;
      for (const frame of client.frames) {
        if (frame.t === "inbox.snapshot") revision = frame.revision;
        if (frame.t === "inbox.patch") {
          assertEquals(
            frame.from,
            revision,
            "recipient publications must stay contiguous",
          );
          assertEquals(frame.revision, frame.from + frame.ops.length);
          revision = frame.revision;
        }
      }
      assertEquals(
        recovery,
        [],
        "admission must not rely on inbox.get recovery",
      );
    } finally {
      client.ws.off("message", receive);
      consumer.stop();
      rpc.close();
      await client.close();
      await app.app.stop();
    }
  });
}
