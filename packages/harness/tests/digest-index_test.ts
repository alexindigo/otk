// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { applyTurnResidencyDelta, SessionIndex } from "@otk/harness";
import { knownDerived } from "@otk/protocol";
import { test } from "../../../tests/support/resources.ts";

test("metadata and digest writes share identity without replacing live attention", () => {
  const index = new SessionIndex();
  const metadata = {
    id: "tstv1-one",
    directory: "/p",
    projectID: "p",
    title: "One",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  index.upsertMetadata(metadata);
  const enriched = {
    ...metadata,
    digest: { state: "ready" as const, revision: 99, turns: {} },
    deleted: { at: 1, how: "provider" as const },
  };
  index.upsertMetadata(enriched);
  assertEquals(index.get(metadata.id)?.deleted, undefined);
  assertEquals(index.get(metadata.id)?.digest, {
    state: "digesting",
    revision: 0,
    turns: {},
  });
  index.applyDigest({
    id: metadata.id,
    revision: 1,
    summary: { state: "ready", revision: 1, messageCount: 0 },
    turns: { upsert: {}, remove: [] },
    deleted: null,
  });
  index.upsertMetadata({
    ...metadata,
    status: "busy",
    title: "Live",
    attention: { ...metadata.attention, permissions: 1 },
  });
  index.applyDigest({
    id: metadata.id,
    revision: 2,
    summary: { state: "ready", revision: 2, messageCount: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: null,
  });
  assertEquals(index.get(metadata.id)?.title, "Live");
  assertEquals(index.get(metadata.id)?.status, "busy");
  assertEquals(index.get(metadata.id)?.attention.permissions, 1);
  assertEquals(index.get(metadata.id)?.digest.messageCount, 1);
  index.applyDigest({
    id: metadata.id,
    revision: 1,
    summary: { state: "ready", revision: 1, messageCount: 0 },
    turns: { upsert: {}, remove: [] },
    deleted: null,
  });
  assertEquals(index.get(metadata.id)?.digest.messageCount, 1);
  index.resetMetadata([]);
  assertEquals(index.get(metadata.id)?.title, "Live");
});
test("unleased turn detail stays at its owner; a lease loads it and release evicts it", () => {
  const index = new SessionIndex();
  const loads: string[] = [];
  index.turnLoader = (id) => loads.push(id);
  const metadata = (id: string) => ({
    id,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const usage = { state: "pending" as const };
  const delta = (id: string, revision: number, turn: string) => ({
    id,
    revision,
    summary: { state: "ready" as const, revision },
    turns: { upsert: { [turn]: usage }, remove: [] },
    deleted: null,
  });
  index.upsertMetadata(metadata("one"));
  index.upsertMetadata(metadata("two"));
  for (let turn = 0; turn < 50; turn++) {
    assertEquals(index.applyDigest(delta("one", turn + 1, `t${turn}`)), true);
  }
  assertEquals(index.get("one")?.digest.turns, {});
  assertEquals(index.get("one")?.digest.revision, 50);
  assertEquals(
    index.applyDigest({
      ...delta("one", 51, "t0"),
      turns: { upsert: {}, remove: ["t0"] },
    }),
    true,
  );
  const release = index.retainTurns("one");
  const again = index.retainTurns("one");
  assertEquals(loads, ["one"]);
  // The owner's keyed replay at the current revision fills the leased entry.
  index.applyDigest(delta("one", 51, "t1"));
  index.applyDigest(delta("one", 52, "t2"));
  assertEquals(Object.keys(index.get("one")!.digest.turns), ["t1", "t2"]);
  assertEquals(index.get("two")?.digest.turns, {});
  release();
  assertEquals(Object.keys(index.get("one")!.digest.turns), ["t1", "t2"]);
  again();
  again();
  assertEquals(index.get("one")?.digest.turns, {});
  assertEquals(index.get("one")?.digest.revision, 52);
  const owned = new SessionIndex();
  owned.upsertMetadata(metadata("one"));
  owned.applyDigest(delta("one", 1, "t0"));
  assertEquals(Object.keys(owned.get("one")!.digest.turns), ["t0"]);
});

test("applyTurnResidencyDelta handles unleased, incremental, single-part and multi-part snapshots", () => {
  const known = (calls: number) =>
    knownDerived(
      {
        calls,
        cost: 0,
        contextPeak: calls,
        tokens: {
          input: calls,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
      "fixture",
      1,
      true,
    );
  const stale = known(1), t1 = known(2), t2 = known(3), t3 = known(4);

  // Unleased ignores incoming turns.
  const unleased = applyTurnResidencyDelta(
    { state: "unleased" },
    {},
    1,
    { upsert: { t1 }, remove: [] },
    { snapshot: true, part: 0, last: true },
  );
  assertEquals(unleased, {
    residency: { state: "unleased" },
    turns: {},
    removedStale: [],
  });

  // Live incremental delta merges without claiming snapshot residency.
  const live = applyTurnResidencyDelta(
    { state: "loading", snapshotRevision: 4, snapshotPart: 0, stagedTurns: {} },
    { stale },
    5,
    { upsert: { t1 }, remove: [] },
    { snapshot: false, part: 0, last: true },
  );
  assertEquals(live.residency, { state: "loading" });
  assertEquals(Object.keys(live.turns).sort(), ["stale", "t1"]);
  assertEquals(live.removedStale, []);

  // Single-part snapshot atomically replaces stale turns and reports removedStale.
  const single = applyTurnResidencyDelta(
    { state: "loading" },
    { stale, t1 },
    6,
    { upsert: { t1: t2 }, remove: [] },
    { snapshot: true, part: 0, last: true },
  );
  assertEquals(single.residency, { state: "resident" });
  assertEquals(single.turns, { t1: t2 });
  assertEquals(single.removedStale, ["stale"]);

  // Multi-part snapshot (parts 0, 1, 2) stages across parts and atomically replaces on last.
  const p0 = applyTurnResidencyDelta(
    { state: "loading" },
    { stale },
    7,
    { upsert: { t1 }, remove: [] },
    { snapshot: true, part: 0, last: false },
  );
  assertEquals(p0.residency.state, "loading");
  assertEquals(p0.residency.snapshotRevision, 7);
  assertEquals(p0.residency.snapshotPart, 0);
  assertEquals(p0.removedStale, []);
  const p1 = applyTurnResidencyDelta(
    p0.residency,
    p0.turns,
    7,
    { upsert: { t2 }, remove: [] },
    { snapshot: true, part: 1, last: false },
  );
  assertEquals(p1.residency.state, "loading");
  assertEquals(p1.residency.snapshotPart, 1);
  assertEquals(p1.removedStale, []);
  const p2 = applyTurnResidencyDelta(
    p1.residency,
    p1.turns,
    7,
    { upsert: { t3 }, remove: [] },
    { snapshot: true, part: 2, last: true },
  );
  assertEquals(p2.residency, { state: "resident" });
  assertEquals(Object.keys(p2.turns).sort(), ["t1", "t2", "t3"]);
  assertEquals(p2.removedStale, ["stale"]);

  // Orphaned snapshot tail without matching staged predecessor is ignored.
  const orphan = applyTurnResidencyDelta(
    { state: "loading" },
    { stale },
    8,
    { upsert: { t1 }, remove: [] },
    { snapshot: true, part: 2, last: true },
  );
  assertEquals(orphan, {
    residency: { state: "loading" },
    turns: { stale },
    removedStale: [],
  });
});

test("SessionIndex invalidates turn residency across remove, evictEntry, reset and transferOwner", () => {
  class ObservableIndex extends SessionIndex {
    readonly publishedRemovals: string[][] = [];
    residencyDuringReset?: string;
    override resetPublished(
      entries: Parameters<SessionIndex["resetPublished"]>[0],
      previous: Parameters<SessionIndex["resetPublished"]>[1],
    ): void {
      this.residencyDuringReset = this.turnResidency("one");
      super.resetPublished(entries, previous);
    }
    override published(
      entry: Parameters<SessionIndex["published"]>[0],
      previous?: Parameters<SessionIndex["published"]>[1],
      delta?: Parameters<SessionIndex["published"]>[2],
    ): void {
      if (delta) this.publishedRemovals.push([...delta.turns.remove]);
      super.published(entry, previous, delta);
    }
    evict(id: string): void {
      this.evictEntry(id);
    }
  }
  const index = new ObservableIndex();
  const loads: { id: string; signal: AbortSignal }[] = [];
  index.turnLoader = (id, signal) => loads.push({ id, signal });
  const metadata = (id: string, owner = "a") => ({
    id,
    owner,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const usage = { state: "pending" as const };
  index.upsertMetadata(metadata("one"));
  assertEquals(index.turnResidency("one"), "unleased");

  const release = index.retainTurns("one");
  assertEquals(index.turnResidency("one"), "loading");
  assertEquals(index.activeTurnLeases(), ["one"]);
  assertEquals(index.incompleteTurnLeases(), ["one"]);
  assertEquals(loads.length, 1);
  assertEquals(loads[0].signal.aborted, false);

  // Incremental delta merges stale turn while remaining loading.
  index.applyDigest({
    id: "one",
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: { stale: usage }, remove: [] },
    deleted: null,
  }, { snapshot: false, part: 0, last: true });
  assertEquals(index.turnResidency("one"), "loading");

  // Complete snapshot marks resident and forwards removedStale to published delta.
  index.applyDigest({
    id: "one",
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: { fresh: usage }, remove: [] },
    deleted: null,
  }, { snapshot: true, part: 0, last: true });
  assertEquals(index.turnResidency("one"), "resident");
  assertEquals(index.incompleteTurnLeases(), []);
  assertEquals(Object.keys(index.get("one")!.digest.turns), ["fresh"]);
  assertEquals(index.publishedRemovals.at(-1), ["stale"]);

  // transferOwner clears stale turns, aborts previous signal and triggers reload.
  const transferred = index.transferOwner(["one"], "a", "b");
  assertEquals(transferred, ["one"]);
  assertEquals(index.get("one")?.digest.turns, {});
  assertEquals(index.get("one")?.digest.revision, 0);
  assertEquals(index.turnResidency("one"), "loading");
  assert(loads[0].signal.aborted);
  assertEquals(loads.length, 2);
  assertEquals(loads[1].signal.aborted, false);

  // Mark resident again before testing evictEntry.
  index.applyDigest({
    id: "one",
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: { next: usage }, remove: [] },
    deleted: null,
  }, { snapshot: true, part: 0, last: true });
  assertEquals(index.turnResidency("one"), "resident");

  // evictEntry invalidates residency; absent entry can never claim resident.
  index.evict("one");
  assert(loads[1].signal.aborted);
  assertEquals(index.turnResidency("one"), "loading");
  assertEquals(index.incompleteTurnLeases(), ["one"]);

  // Re-adding and loading via snapshot reaches resident, then remove() invalidates.
  index.upsertMetadata(metadata("one", "b"));
  index.applyDigest({
    id: "one",
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: { next: usage }, remove: [] },
    deleted: null,
  }, { snapshot: true, part: 0, last: true });
  assertEquals(index.turnResidency("one"), "resident");
  index.remove("one");
  assertEquals(index.turnResidency("one"), "loading");
  assertEquals(index.incompleteTurnLeases(), ["one"]);

  // Re-add and mark resident, then reset([]) drops "one" and invalidates before resetPublished.
  index.upsertMetadata(metadata("one", "b"));
  index.applyDigest({
    id: "one",
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: { next: usage }, remove: [] },
    deleted: null,
  }, { snapshot: true, part: 0, last: true });
  assertEquals(index.turnResidency("one"), "resident");
  index.reset([]);
  assertEquals(index.residencyDuringReset, "loading");
  assertEquals(index.turnResidency("one"), "loading");
  assertEquals(index.incompleteTurnLeases(), ["one"]);

  release();
  assertEquals(index.turnResidency("one"), "unleased");
  assertEquals(index.activeTurnLeases(), []);
  assertEquals(index.incompleteTurnLeases(), []);
});
