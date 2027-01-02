// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../support/resources.ts";
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  enrichHistoricalTerminal,
  entityKey,
  type EntityState,
  type IndexEntry,
  type IndexMetadata,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import {
  collectAffectedEntityKeys,
  EntityStates,
  sessionTerminals,
} from "../../../core/index/entity-states.ts";
import {
  SessionSupervision,
  supportsSettlement,
} from "../../../core/index/supervision.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { ProjectSummaries } from "../../../core/index/project-summaries.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";

const base: IndexMetadata = {
  id: "s",
  directory: "/p",
  projectID: "p",
  title: "session",
  archived: false,
  status: "idle",
  timeCreated: 1,
  timeUpdated: 1,
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
};
const keys = (...values: string[]) => ({ keys: values, fresh: true });

test("settlement support borrows the declared adapter fact and fails closed when absent", () => {
  assertEquals(supportsSettlement({ supportsSettlement: true }), true);
  assertEquals(supportsSettlement({ supportsSettlement: false }), false);
  assertEquals(supportsSettlement({}), false);
  assertEquals(supportsSettlement(undefined), false);
});

test("the session entity retains live terminal provenance through historical enrichment", () => {
  const o = owner();
  const activity = enrichHistoricalTerminal(
    { terminal: 10, terminalOrigin: "live" },
    { terminal: 10, outcome: "succeeded", terminalOrigin: "historical" },
  );
  o.put({ ...base, activity });
  assertEquals(o.get("s")?.terminalOrigin, "historical");
  assertEquals(o.get("s")?.terminalObservedLive, true);
  assertEquals(o.get("s")?.outcome, "succeeded");
  o.put({ ...base, activity: { terminal: 20, terminalOrigin: "historical" } });
  assertEquals(o.get("s")?.terminalObservedLive, undefined);
  // The committed-terminal cache carries the same provenance, not just outcome.
  const supervision = new SessionSupervision(() => "", () => 10);
  assertEquals(
    supervision.session({ ...base, activity }, 0).terminalObservedLive,
    true,
  );
  assertEquals(supervision.session(base, 0).terminalObservedLive, true);
});

test("native descendant work and input counts follow ancestry independently of lamp and PTYs", () => {
  const o = owner();
  o.put({ ...base, id: "a" });
  o.put({ ...base, id: "b" });
  const middle = { ...base, id: "middle", parentID: "a" };
  o.put(middle);
  const child: IndexMetadata = {
    ...base,
    id: "child",
    parentID: "middle",
    activity: {
      terminal: 10,
      outcome: "failed",
      work: keys("run"),
      inputs: keys("q"),
      permissions: keys("p"),
    },
  };
  o.supervision.permissions(() => []);
  o.put(child);
  const facts = (id: string) => {
    const value = o.get(id)!.evidence!.descendants;
    return [value.activeWork, value.pendingInputs];
  };
  assertEquals(o.get("child")?.counts.working, 0);
  assertEquals(o.get("child")?.evidence?.nativePendingPermissions, 1);
  assertEquals(o.get("child")?.evidence?.permissions, 0);
  assertEquals(facts("a"), [1, 1]);
  assertEquals(facts("middle"), [1, 1]);
  o.put({ ...middle, parentID: "b" });
  assertEquals(facts("a"), [0, 0]);
  assertEquals(facts("b"), [1, 1]);
  o.put({ ...child, activity: { terminal: 10, outcome: "failed" } });
  assertEquals(o.get("b")?.evidence?.descendants.blocked, 1);
  assertEquals(facts("b"), [0, 0]);
  o.states.terminalOwners({
    counts: {
      sessions: new Map([["child", 1]]),
      ownedSessions: new Map(),
      checkouts: new Map(),
    },
    runningIDs: () => [1],
  });
  o.put({ ...child, activity: {} });
  assertEquals(o.get("child")?.dependencies, 1);
  assertEquals(facts("b"), [0, 0]);
  o.put(child);
  assertEquals(facts("b"), [1, 1]);
  o.put({ ...child, deleted: { at: 1, how: "provider" } });
  assertEquals(facts("b"), [0, 0]);
  o.put(child);
  o.states.remove("child");
  assertEquals(facts("b"), [0, 0]);
});

test("Inbox entity observers are synchronous, committed, session-only and distinguish permanent removal", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const index = new IndexStore();
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const observed: {
    ids: string[];
    removals: readonly { id: string; permanent: boolean }[];
  }[] = [];
  index.upsert(base);
  const stop = inbox.observeEntities((upserts, removals) => {
    assertEquals(db.inWrite, false);
    assertEquals(upserts.every((value) => value.kind === "session"), true);
    observed.push({ ids: upserts.map((value) => value.id), removals });
  });
  try {
    db.write(() => {
      inbox.states.session({ ...base, activity: { work: keys("run") } }, 0);
      assertEquals(observed, []);
    });
    assertEquals(observed.some((event) => event.ids.includes(base.id)), true);
    observed.length = 0;
    assertThrows(() =>
      db.write(() => {
        inbox.states.session({ ...base, id: "rollback" }, 0);
        throw new Error("rollback");
      })
    );
    assertEquals(observed, []);
    inbox.states.remove(base.id);
    assertEquals(observed.at(-1)?.removals, [{
      id: base.id,
      permanent: false,
    }]);
    observed.length = 0;
    index.applyDigest({
      id: base.id,
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 1, how: "provider" },
    });
    assertEquals(
      observed.some((event) =>
        event.removals.some((row) => row.id === base.id && row.permanent)
      ),
      true,
    );
    observed.length = 0;
    index.remove("not-resident");
    assertEquals(observed.at(-1)?.removals, [{
      id: "not-resident",
      permanent: true,
    }]);
    stop();
    observed.length = 0;
    index.upsert({ ...base, id: "unsubscribed" });
    assertEquals(observed, []);
  } finally {
    stop();
    inbox.close();
    await db.close();
  }
});

test("affected entity keys keep explicit targets and omit untracked rollups", () => {
  const session = entityKey("session", "session");
  const taskID = taskEntityID("task", "explicit");
  const task = entityKey("task", taskID);
  const parent = entityKey("session", "parent");
  const checkout = entityKey("checkout", "/p");
  const untracked = entityKey("task", taskEntityID("discovered", "/p"));
  const present = new Set([parent, checkout]);
  assertEquals(
    collectAffectedEntityKeys({
      sessions: ["session", "session"],
      taskID,
      candidates: [session, parent, checkout, parent, untracked],
      hasState: (key) => present.has(key),
    }),
    [session, task, parent, checkout],
  );
});

test("sessionTerminals publishes only the requested owner's live and running counts", () => {
  const inventory = {
    counts: {
      ownedSessions: new Map([["idle", 1], ["mixed", 3]]),
      sessions: new Map([["mixed", 2]]),
      checkouts: new Map([["/p", 2]]),
    },
  };
  assertEquals(sessionTerminals(undefined, "idle"), { count: 0, running: 0 });
  assertEquals(sessionTerminals(inventory, "absent"), { count: 0, running: 0 });
  assertEquals(sessionTerminals(inventory, "idle"), { count: 1, running: 0 });
  assertEquals(sessionTerminals(inventory, "mixed"), { count: 3, running: 2 });
});

test("one publication packet derives and publishes one final Discovered roster", () => {
  const { states, put, published } = owner();
  states.publicationPacket(() => {
    put({ ...base, id: "old" });
    put({ ...base, id: "new" });
    assertEquals(
      published.flatMap(({ upserts }) => upserts).filter((state) =>
        state.discovered
      ),
      [],
    );
  });
  const roster = published.flatMap(({ upserts }) => upserts).flatMap((state) =>
    state.discovered ? [state.discovered] : []
  );
  assertEquals(roster.map(({ roots, members }) => ({ roots, members })), [{
    roots: 2,
    members: 2,
  }]);
});

function owner(
  openedByUser?: (id: string) => number | undefined,
  onListingChanged?: () => void,
) {
  const clock = new ManualClock();
  const mature = () => clock.runNext();
  const entries = new Map<string, IndexMetadata>();
  const published: { upserts: EntityState[]; removals: string[] }[] = [];
  const family = {
    getMetadata: (id: string) => entries.get(id),
    ancestors(id: string) {
      const result: string[] = [];
      let parent = entries.get(id)?.parentID;
      while (parent && !result.includes(parent)) {
        result.push(parent);
        parent = entries.get(parent)?.parentID;
      }
      return result;
    },
    descendants(id: string) {
      const ids = new Set([id]);
      for (const current of ids) {
        for (const entry of entries.values()) {
          if (entry.parentID === current) ids.add(entry.id);
        }
      }
      return ids;
    },
  };
  const supervision = new SessionSupervision();
  let roots = new Map<string, string>();
  let taskDirectory = "/p";
  const states = new EntityStates(
    supervision,
    family,
    (upserts, removals) =>
      published.push({ upserts: [...upserts], removals: [...removals] }),
    clock,
    undefined,
    openedByUser,
    (id) => {
      const row = entries.get(id);
      if (!row) return undefined;
      const rootID = family.ancestors(id).at(-1) ?? id;
      if (!entries.has(rootID)) return { kind: "pending" };
      const task = roots.get(rootID);
      return task
        ? {
          kind: "assigned",
          rootID,
          taskID: task.slice("task/".length),
          taskDirectory,
        }
        : { kind: "unassigned", rootID };
    },
    undefined,
    undefined,
    undefined,
    undefined,
    onListingChanged,
  );
  const put = (entry: IndexMetadata, seen = 0) => {
    entries.set(entry.id, entry);
    return states.session(entry, seen);
  };
  const get = (id: string) => states.get(entityKey("session", id));
  return {
    entries,
    family,
    published,
    states,
    supervision,
    put,
    get,
    mature,
    roots(next: Map<string, string>, directory = "/p") {
      const keys = new Set([...roots.keys(), ...next.keys()]);
      roots = next;
      taskDirectory = directory;
      states.membershipChanged(keys);
    },
  };
}

test("task scalar packets reuse the immutable helper rollup without rereading members", () => {
  const o = owner();
  const task = "task/many-roots";
  const quiet = Array.from({ length: 64 }, (_, i) => `quiet-${i}`);
  const active = Array.from({ length: 16 }, (_, i) => `active-${i}`);
  const anchor = { ...base, id: "anchor" };
  const unrelated = { ...base, id: "unrelated" };
  o.roots(
    new Map([
      ...quiet.map((id) => [id, task] as const),
      ...active.map((id) => [id, task] as const),
      [anchor.id, task],
      [unrelated.id, "task/unrelated"],
    ]),
  );
  o.states.publicationPacket(() => {
    for (const id of quiet) o.put({ ...base, id });
    for (const [i, id] of active.entries()) {
      o.put({ ...base, id });
      o.put({
        ...base,
        id: `helper-${i}`,
        parentID: id,
        timeCreated: i,
        activity: { work: keys(id) },
      });
    }
    o.put(anchor);
    o.put(unrelated);
  });
  const get = () => o.states.get(entityKey("task", task))!;
  const previous = get();
  const unrelatedState = o.states.get(entityKey("task", "task/unrelated"));
  const values = o.states.values();
  const getState = values.get.bind(values);
  const metadata = o.family.getMetadata;
  let sessionReads = 0;
  const metadataReads: string[] = [];
  values.get = (key) => {
    if (key.startsWith("session:")) sessionReads++;
    return getState(key);
  };
  o.family.getMetadata = (id) => {
    metadataReads.push(id);
    return metadata(id);
  };
  o.published.length = 0;
  o.states.publicationPacket(() => {
    o.put({ ...anchor, activity: { terminal: 20 } });
    o.put({ ...anchor, activity: { terminal: 21 } });
  });
  assertEquals(sessionReads <= 12, true, `session reads: ${sessionReads}`);
  assertEquals(metadataReads.filter((id) => id !== anchor.id), []);
  assertStrictEquals(get().helpers, previous.helpers);
  assertEquals(get().helpers?.ids, active.map((_, i) => `helper-${i}`));
  assertEquals(get().helpers?.lamps?.all.state, "working");
  assertEquals(get().state, "finished");
  assertEquals(get().counts, {
    blocked: 0,
    working: 16,
    finished: 1,
    unseen: 1,
  });
  assertEquals(
    o.published.flatMap(({ upserts }) => upserts).filter(({ kind }) =>
      kind === "task"
    ),
    [get()],
  );
  assertStrictEquals(
    o.states.get(entityKey("task", "task/unrelated")),
    unrelatedState,
  );

  // Updating one helper may materialize a new result, but still does not read
  // the other roots or look up unchanged ordering metadata during the merge.
  sessionReads = 0;
  metadataReads.length = 0;
  o.put({ ...o.entries.get("helper-8")!, activity: { terminal: 40 } });
  assertEquals(sessionReads <= 12, true, `session reads: ${sessionReads}`);
  assertEquals(metadataReads.filter((id) => id !== "helper-8"), []);
  assertEquals(get().helpers?.ids, [
    "helper-8",
    ...active.flatMap((_, i) => i === 8 ? [] : [`helper-${i}`]),
  ]);
  assertEquals(get().helpers?.lamps?.all.state, "finished");
});

test("task helper deltas preserve priority, clocks and lamps through row and membership changes", () => {
  const opened = new Set(["opened"]);
  const o = owner((id) => opened.has(id) ? 20 : undefined);
  const root = { ...base, id: "root" };
  const task = (id = "session/root") => o.states.get(entityKey("task", id));
  const helper = (id: string, timeCreated = 1): IndexMetadata => ({
    ...base,
    id,
    parentID: root.id,
    timeCreated,
  });
  const run = (id: string, timeCreated: number, startedAt: number) =>
    o.put({
      ...helper(id, timeCreated),
      activity: {
        work: {
          ...keys(id),
          items: [{
            id,
            kind: "execution",
            label: "Run",
            title: id,
            startedAt,
          }],
        },
      },
    });
  const finish = (id: string, terminal: number, seen = 0) =>
    o.put({ ...helper(id), activity: { terminal } }, seen);
  o.states.publicationPacket(() => {
    run("a", 10, 50);
    run("b", 20, 50);
    finish("older", 30);
    finish("newer", 40);
    o.put(helper("opened"));
    o.put({ ...helper("question"), activity: { inputs: keys("q") } });
    o.put(root); // Late parent transfers the already observed helper evidence.
  });
  const original = task()?.helpers;
  assertEquals(original, {
    ids: ["question", "newer", "older", "a", "b", "opened"],
    counts: { running: 2, needsYou: 1, finished: 2, opened: 1 },
    lamps: {
      all: { state: "blocked" },
      groups: {
        running: { state: "working" },
        needsYou: { state: "blocked" },
        finished: { state: "finished" },
        opened: { state: "none" },
      },
    },
  });
  run("b", 5, 50); // Creation-only change, with no new session verdict.
  assertEquals(task()?.helpers?.ids.slice(3, 5), ["b", "a"]);
  run("a", 10, 45);
  assertEquals(task()?.helpers?.ids.slice(3, 5), ["a", "b"]);
  finish("older", 60);
  assertEquals(task()?.helpers?.ids.slice(1, 3), ["older", "newer"]);
  assertEquals(original?.ids, [
    "question",
    "newer",
    "older",
    "a",
    "b",
    "opened",
  ]);

  o.states.publicationPacket(() => {
    o.roots(new Map([[root.id, "task/moved"]]));
    finish("newer", 40, 40);
    o.put({ ...helper("older"), deleted: { at: 61, how: "provider" } });
    o.entries.delete("question");
    o.states.remove("question");
    opened.delete("opened");
    o.put(helper("opened"));
  });
  assertEquals(task(), undefined);
  assertEquals(task("task/moved")?.helpers, {
    ids: ["a", "b"],
    counts: { running: 2, needsYou: 0, finished: 0 },
    lamps: {
      all: { state: "working" },
      groups: {
        running: { state: "working" },
        needsYou: { state: "none" },
        finished: { state: "none" },
      },
    },
  });
  assertEquals(task("task/moved")?.state, "working");
  assertEquals(o.states.finishedHelpers("task/moved"), []);
});

test("Discovered carries proven roots and their cross-checkout helpers once", () => {
  const o = owner();
  const discovered = () => o.states.get(entityKey("task", "discovered//p"));
  o.put(base);
  o.put({
    ...base,
    id: "helper",
    directory: "/q",
    parentID: base.id,
    activity: { work: keys("helper-run") },
  });
  o.put({
    ...base,
    id: "unresolved",
    parentID: "missing",
    activity: { work: keys("unresolved-run") },
  });
  assertEquals(discovered()?.counts.working, 1);
  assertEquals(discovered()?.discovered, {
    roots: 1,
    members: 2,
    roster: [{
      id: base.id,
      directory: base.directory,
      title: base.title,
      timeCreated: base.timeCreated,
      timeUpdated: base.timeUpdated,
    }],
  });
  assertEquals(discovered()?.state, "working");
  assertEquals(o.states.get(entityKey("task", "discovered//q")), undefined);
  o.roots(new Map([[base.id, "task/owner"]]));
  assertEquals(discovered(), undefined);
  assertEquals(
    o.states.get(entityKey("task", "task/owner"))?.counts.working,
    1,
  );
  o.roots(new Map());
  assertEquals(discovered()?.counts.working, 1);
  o.put({ ...base, title: "Renamed", timeUpdated: 2 });
  assertEquals(discovered()?.discovered?.roster?.[0]?.title, "Renamed");
  o.put({
    ...base,
    id: "helper",
    directory: "/q",
    parentID: "missing",
  });
  assertEquals(discovered()?.state, "none");
});

test("a directory-only root move relocates the whole Discovered family", () => {
  const o = owner();
  const discovered = (dir: string) =>
    o.states.get(entityKey("task", taskEntityID("discovered", dir)));
  o.put(base);
  o.put({
    ...base,
    id: "helper",
    directory: "/helper",
    parentID: base.id,
    activity: { work: keys("helper-run") },
  });
  assertEquals(discovered("/p")?.counts.working, 1);
  o.put({ ...base, directory: "/moved" });
  assertEquals(discovered("/p"), undefined);
  assertEquals(discovered("/moved")?.counts.working, 1);
  assertEquals(discovered("/moved")?.discovered?.members, 2);
  assertEquals(discovered("/moved")?.discovered?.roster?.[0]?.id, base.id);
});

test("an orphan result and an in-flight settlement read prove no live session work", () => {
  const o = owner();
  for (const pending of ["native-confirmation", "result:orphan"]) {
    o.put({
      ...base,
      activity: {
        terminal: 50,
        outcome: "succeeded",
        completion: { pending: [pending] },
        work: keys(),
      },
    }, 50);
    const state = o.get(base.id);
    assertEquals(state?.state, "none");
    assertEquals(state?.evidence?.work, false);
    assertEquals(state?.evidence?.nativeRun, undefined);
    assertEquals(state?.evidence?.settlement, undefined);
    assertEquals(o.states.composerLink(base.id), "none");
  }
});

test("successful session settles only after native confirmation of its current work", () => {
  const o = owner();
  const success = {
    terminal: 50,
    outcome: "succeeded" as const,
    terminalOrigin: "live" as const,
  };
  const put = (activity: IndexMetadata["activity"]) =>
    o.put({ ...base, activity });
  const settlement = () => o.get(base.id)?.evidence?.settlement?.id;
  put({ work: keys("run") });
  put(success);
  assertEquals(settlement(), undefined);
  for (const pending of ["queued", "parked", "starting", "returning"]) {
    put({
      ...success,
      completion: {
        pending: [pending],
        continuation: [pending],
        confirmed: 50,
      },
    });
    assertEquals(settlement(), undefined);
    assertEquals(o.get(base.id)?.state, "working");
    assertEquals(o.states.composerLink(base.id), "running");
  }
  put({ ...success, completion: { pending: [], confirmed: 49 } });
  assertEquals(settlement(), undefined);
  o.put({
    ...base,
    activityAuthority: "stale",
    activity: { ...success, completion: { pending: [], confirmed: 50 } },
  });
  assertEquals(settlement(), undefined);
  put({
    ...success,
    completion: { pending: [], confirmed: 50 },
    inputs: keys("question"),
  });
  assertEquals(settlement(), undefined);
  put({ ...success, completion: { pending: [], confirmed: 50 } });
  assertEquals(settlement(), 50);
  assertEquals(o.get(base.id)?.state, "finished");
  const child = { ...base, id: "helper", parentID: base.id };
  o.put({ ...child, activity: { terminal: 58, outcome: "succeeded" } });
  assertEquals(settlement(), 50, "an unseen child end is not pending delivery");
  o.put({
    ...child,
    activity: {
      terminal: 58,
      outcome: "succeeded",
      delivered: { parentID: base.id, receipt: "result", terminal: 58 },
    },
  });
  assertEquals(settlement(), 50);
  const publications = o.published.length;
  put({ ...success, completion: { pending: [], confirmed: 50 } });
  assertEquals(o.published.length, publications);
  put({ ...success, work: keys("next-run") });
  assertEquals(settlement(), undefined);
  o.supervision.freshness(false);
  put({ ...success, completion: { pending: [], confirmed: 50 } });
  assertEquals(settlement(), undefined);
});

test("composer link owns native work and task helper activity independently of lamps", () => {
  const o = owner(), link = () => o.states.composerLink(base.id);
  o.put(base);
  assertEquals(link(), "none");
  o.states.operation(base.id, "working");
  o.put(base);
  // 2.265 addendum 1: operation feedback is not agent activity.
  assertEquals(o.get(base.id)?.state, "none");
  assertEquals(link(), "none");
  o.states.operation(base.id);
  o.put({ ...base, activity: { work: keys("native-run") } });
  assertEquals(o.get(base.id)?.evidence?.nativeRun, true);
  assertEquals(link(), "running");
  o.put({
    ...base,
    activity: {
      work: {
        ...keys("old-shell"),
        items: [{
          id: "old-shell",
          kind: "shell",
          label: "Shell",
          title: "sleep",
          startedAt: Date.now() - 7 * 86_400_000,
        }],
      },
      inputs: keys("live-question"),
    },
  });
  assertEquals(o.get(base.id)?.state, "blocked");
  assertEquals(o.get(base.id)?.evidence?.nativeRun, undefined);
  assertEquals(o.get(base.id)?.shells?.state, "working");
  assertEquals(link(), "running");
  o.put(base);
  const helper = { ...base, id: "helper", parentID: base.id, directory: "/q" };
  o.put({ ...helper, activity: { terminal: 70, outcome: "succeeded" } });
  assertEquals(link(), "idle");
  o.put({
    ...helper,
    activity: { work: keys("cross-checkout-run") },
  });
  o.put({
    ...helper,
    id: "waiting",
    activity: { inputs: keys("another-question") },
  });
  assertEquals(o.get(base.id)?.state, "none");
  assertEquals(link(), "running");
  o.supervision.freshness(false);
  o.put({ ...helper, activity: { work: keys("cross-checkout-run") } });
  o.put({ ...helper, id: "waiting" });
  assertEquals(link(), "none");
});

test("terminal dependencies stay independent of freshness and session lamps", () => {
  const o = owner();
  let running = [1, 2];
  o.states.terminalOwners({
    get counts() {
      const sessions = new Map(
        running.length ? [[base.id, running.length]] : [],
      );
      return { ownedSessions: sessions, sessions, checkouts: new Map() };
    },
    runningIDs: () => running,
  });
  o.supervision.freshness(false);
  const native = o.put(base);
  assertEquals(native.state, "none");
  assertEquals(o.get(base.id)?.state, "none");
  assertEquals(o.get(base.id)?.dependencies, 2);
  o.put({ ...base, deleted: { at: 1, how: "provider" } });
  assertEquals(o.get(base.id), undefined);
  running = [];
  o.put(base);
  assertEquals(o.get(base.id)?.dependencies, undefined);
});

test("D72: a helper leaves the roster after human seen or matching parent delivery", () => {
  const o = owner();
  const entry = { ...base, parentID: "root" };
  o.put({
    ...entry,
    activity: {
      work: {
        ...keys("run"),
        items: [{
          id: "run",
          kind: "execution",
          label: "Execution",
          title: "Work",
          startedAt: 10,
        }],
      },
    },
  });
  assertEquals(o.get("s")?.evidence?.run, { startedAt: 10 });
  const terminal = {
    ...entry,
    activity: { terminal: 50, outcome: "succeeded" as const },
  };
  o.put(terminal);
  assertEquals(o.get("s")?.evidence?.helper, "finished");
  o.put(terminal, 50);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.evidence?.helper, undefined);
  assertEquals(o.get("s")?.evidence?.run, { startedAt: 10, endedAt: 50 });
  for (
    const delivered of [
      { parentID: "foreign", receipt: "result", terminal: 50 },
      { parentID: "root", receipt: "", terminal: 50 },
      { parentID: "root", receipt: "result", terminal: 49 },
    ]
  ) {
    o.put({ ...terminal, activity: { ...terminal.activity, delivered } });
    assertEquals(o.get("s")?.evidence?.helper, "finished");
  }
  o.put({
    ...terminal,
    activity: {
      ...terminal.activity,
      delivered: { parentID: "root", receipt: "result", terminal: 50 },
    },
  });
  assertEquals(o.get("s")?.evidence?.helper, undefined);
  o.put({ ...entry, activity: { work: keys("rerun"), terminal: 50 } }, 50);
  assertEquals(o.get("s")?.evidence?.run, undefined);
  o.put({
    ...entry,
    activity: {
      work: {
        ...keys("rerun"),
        items: [{
          id: "rerun",
          kind: "execution",
          label: "Execution",
          title: "Rerun",
          startedAt: 60,
        }],
      },
      terminal: 50,
    },
  }, 50);
  assertEquals(o.get("s")?.evidence?.run, { startedAt: 60 });
});

test("each supervision verdict maps to one session lamp state and cause", () => {
  const o = owner();
  o.put(base);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.counts, {
    blocked: 0,
    working: 0,
    finished: 0,
    unseen: 0,
  });
  o.put({ ...base, activity: { work: keys("run") } });
  assertEquals(o.get("s")?.state, "working");
  assertEquals(o.get("s")?.previous, "none");
  assertEquals(o.get("s")?.evidence?.work, true);
  assertEquals(o.get("s")?.counts.working, 1);
  o.put({
    ...base,
    activity: { work: keys("run"), permissions: keys("per_1") },
    attention: { ...base.attention, permissions: 1 },
  });
  assertEquals(o.get("s")?.state, "working");
  o.mature();
  assertEquals(o.get("s")?.state, "blocked");
  assertEquals(o.get("s")?.cause, "permission");
  assertEquals(o.get("s")?.previous, "working");
  // Work evidence stays visible while the blocker wins.
  assertEquals(o.get("s")?.evidence?.work, true);
  assertEquals(o.get("s")?.evidence?.permissions, 1);
  assertEquals(o.get("s")?.evidence?.requests?.permissions, [{ id: "per_1" }]);
  // A question is never graced, so it wins the cause over a permission.
  o.put({
    ...base,
    activity: {
      work: keys("run"),
      permissions: keys("per_1"),
      inputs: keys("que_1"),
    },
  });
  assertEquals(o.get("s")?.cause, "question");
  assertEquals(o.get("s")?.evidence?.requests?.questions, [{ id: "que_1" }]);
  o.put({ ...base, activity: { terminal: 50, outcome: "succeeded" } });
  assertEquals(o.get("s")?.state, "finished");
  assertEquals(o.get("s")?.cause, undefined);
  assertEquals(o.get("s")?.previous, "blocked");
  assertEquals(o.get("s")?.counts, {
    blocked: 0,
    working: 0,
    finished: 1,
    unseen: 1,
  });
  assertEquals(o.get("s")?.terminal, 50);
  assertEquals(o.get("s")?.outcome, "succeeded");
  // Seen: no evidence is grey (D6).
  o.put({ ...base, activity: { terminal: 50, outcome: "succeeded" } }, 50);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.counts.unseen, 0);
});

test("current diagnostics retain their row marker without inventing a failed run", () => {
  const o = owner();
  const observed: IndexMetadata = {
    ...base,
    attention: {
      ...base.attention,
      error: "Unavailable",
      errorState: {
        revision: 1,
        observations: [{ id: "http", source: "http", message: "Unavailable" }],
      },
    },
  };
  o.put(observed);
  assertEquals(o.get("s")?.evidence?.error, true);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.outcome, undefined);
  assertEquals(o.get("s")?.evidence?.failure, undefined);
  o.put({
    ...observed,
    attention: {
      ...base.attention,
      errorState: {
        revision: 2,
        observations: observed.attention.errorState!.observations.map((
          item,
        ) => ({
          ...item,
          cleared: true,
        })),
      },
    },
  });
  assertEquals(o.get("s")?.evidence?.error, undefined);
  o.put({
    ...base,
    attention: { ...base.attention, error: "Legacy current diagnostic" },
  });
  assertEquals(o.get("s")?.evidence?.error, true);
  o.put(base);
  assertEquals(o.get("s")?.evidence?.error, undefined);
});

test("auto-approved permissions do not block and carry no request identities", () => {
  const o = owner();
  o.supervision.permissions(() => []);
  o.put({
    ...base,
    activity: { work: keys("run"), permissions: keys("per_1") },
    attention: { ...base.attention, permissions: 1 },
  });
  assertEquals(o.get("s")?.state, "working");
  assertEquals(o.get("s")?.evidence?.permissions, 0);
  assertEquals(o.get("s")?.evidence?.nativePendingPermissions, 1);
  assertEquals(o.get("s")?.evidence?.requests?.permissions, []);
});

test("retry evidence shares the interpreter's native freshness rather than retained metadata", () => {
  const o = owner();
  const row: IndexMetadata = {
    ...base,
    status: "retry",
    retry: { attempt: 2, message: "Waiting", next: 100 },
    activity: { work: keys("retry") },
  };
  o.put(row);
  assertEquals(o.get("s")?.evidence?.retry?.attempt, 2);
  o.supervision.freshness(false);
  o.put(row);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.evidence?.retry, undefined);
});

test("D81: a delivered failed helper leaves attention but preserves its failure", () => {
  const o = owner();
  o.states.project("/p", []);
  o.states.project("/other", []);
  const project = (id: string) => o.states.get(entityKey("project", id));
  o.states.member("parent", "/p");
  const parent = { ...base, id: "parent", activity: { work: keys("parent") } };
  o.put(parent);
  const helper: IndexMetadata = {
    ...base,
    id: "helper",
    directory: "/other",
    parentID: "parent",
    activity: {
      terminal: 70,
      outcome: "failed",
    },
  };
  o.states.member(helper.id, "/other");
  o.put(helper);
  const roster = () => o.states.get(entityKey("task", "session/parent"));
  assertEquals(o.get("helper")?.state, "blocked");
  assertEquals(o.get("helper")?.cause, "failedHelper");
  assertEquals(o.get("helper")?.evidence?.helper, "needsYou");
  assertEquals(roster()?.state, "blocked");
  assertEquals(project("/p")?.state, "working");
  assertEquals(project("/other")?.state, "blocked");
  assertEquals(roster()?.helpers?.counts.needsYou, 1);
  assertEquals(o.get("helper")?.outcome, "failed");
  // The parent's own lamp is its own state (D35); the child is evidence.
  assertEquals(o.get("parent")?.state, "working");
  assertEquals(o.get("parent")?.evidence?.descendants.blocked, 1);
  // An unseen failure is immediate, so a pending permission cannot grace it.
  o.put({
    ...helper,
    activity: { ...helper.activity, permissions: keys("per_1") },
  });
  assertEquals(o.get("helper")?.cause, "failedHelper");
  // The existing blocker wins even after the child rewakes (F02).
  o.put({ ...helper, activity: { ...helper.activity, work: keys("new-run") } });
  assertEquals(o.get("helper")?.state, "blocked");
  assertEquals(o.get("helper")?.evidence?.helper, "needsYou");
  const delivered = { parentID: "parent", receipt: "r", terminal: 70 };
  o.put({ ...helper, activity: { ...helper.activity, delivered } });
  assertEquals(o.get("helper")?.state, "none");
  assertEquals(o.get("helper")?.outcome, "failed");
  assertEquals(o.get("helper")?.evidence?.helper, undefined);
  assertEquals(roster()?.state, "working");
  assertEquals(project("/p")?.state, "working");
  assertEquals(project("/other")?.state, "none");
  assertEquals(roster()?.helpers?.counts.needsYou ?? 0, 0);
  assertEquals(o.get("parent")?.evidence?.descendants.blocked, 0);
  // A succeeded helper's delivery is its acknowledgement (D58).
  o.put({
    ...helper,
    activity: { ...helper.activity, delivered, outcome: "succeeded" },
  });
  assertEquals(o.get("helper")?.state, "none");
});

test("descendant evidence follows moves, deletion and removal without touching own state", () => {
  const o = owner();
  o.put({ ...base, id: "a" });
  o.put({ ...base, id: "b" });
  const child = {
    ...base,
    id: "c",
    parentID: "a",
    activity: { work: keys("run") },
  };
  o.put(child);
  assertEquals(o.get("a")?.evidence?.descendants.working, 1);
  o.put({ ...child, parentID: "b" });
  assertEquals(o.get("a")?.evidence?.descendants.working, 0);
  assertEquals(o.get("b")?.evidence?.descendants.working, 1);
  assertEquals(o.get("b")?.state, "none");
  o.published.length = 0;
  o.put({ ...child, parentID: "b", deleted: { at: 1, how: "provider" } });
  assertEquals(o.get("c"), undefined);
  assertEquals(o.get("b")?.evidence?.descendants.working, 0);
  assertEquals(o.published.flatMap((p) => p.removals), [
    entityKey("session", "c"),
  ]);
  o.put(child);
  o.entries.delete("c");
  o.published.length = 0;
  o.states.remove("c");
  assertEquals(o.get("c"), undefined);
  assertEquals(o.get("a")?.evidence?.descendants.working, 0);
  assertEquals(o.published.at(-1)?.removals, [entityKey("session", "c")]);
});

test("an unchanged session publishes nothing", () => {
  const o = owner();
  const entry = { ...base, activity: { work: keys("run") } };
  o.put(entry);
  o.published.length = 0;
  o.put(entry);
  assertEquals(o.published, []);
});

test("2.99: only fresh shells in the session contribute to its shell roster and lamp", () => {
  const o = owner();
  const shell = {
    id: "shell",
    kind: "shell" as const,
    label: "Shell",
    title: "sleep 120",
    startedAt: 10,
  };
  const entry = {
    ...base,
    activity: {
      inputs: keys("pending-question"),
      work: {
        ...keys(shell.id, "run"),
        items: [shell, { ...shell, id: "ended" }, {
          ...shell,
          id: "run",
          kind: "execution" as const,
        }],
      },
    },
  };
  o.put(entry);
  o.put({
    ...base,
    id: "child",
    parentID: base.id,
    activity: {
      work: {
        ...keys("child-shell"),
        items: [{ ...shell, id: "child-shell" }],
      },
    },
  });
  const task = () => o.states.get(entityKey("task", "session/s"));
  assertEquals(task()?.state, "blocked");
  assertEquals(o.get(base.id)?.state, "blocked");
  const { kind: _kind, ...row } = shell;
  assertEquals(o.get(base.id)?.shells, {
    items: [row],
    count: 1,
    state: "working",
  });
  const empty = { items: [], count: 0, state: "none" } as const;
  o.put({
    ...entry,
    activity: {
      ...entry.activity,
      work: { ...entry.activity.work, fresh: false },
    },
  });
  assertEquals(o.get(base.id)?.shells, empty);
  o.put({
    ...entry,
    activity: {
      ...entry.activity,
      work: { ...entry.activity.work, ...keys("run") },
    },
  });
  assertEquals(o.get(base.id)?.shells, empty);
  assertEquals(o.get(base.id)?.evidence?.work, true);
  assertEquals(task()?.state, "blocked");
  assertEquals(o.get("child")?.shells?.count, 1);
});

test("live work belongs to the entity owner, including blocked helpers, title changes and retirement", () => {
  const o = owner();
  o.put({ ...base, id: "root" });
  const helper: IndexMetadata = {
    ...base,
    id: "child",
    parentID: "root",
    title: "Original helper",
    activity: { work: keys("native"), permissions: keys("permission") },
  };
  o.put(helper);
  o.mature();
  assertEquals(o.get("root")?.state, "none");
  assertEquals(
    o.get("root")?.evidence?.liveWork?.map((
      item,
    ) => [item.id, item.kind, item.title, item.state]),
    [["child", "helper", "Original helper", "blocked"]],
  );
  o.put({ ...helper, title: "Renamed helper" });
  assertEquals(o.get("root")?.evidence?.liveWork?.[0].title, "Renamed helper");
  o.put({ ...helper, activity: { work: keys("native") } });
  assertEquals(o.get("root")?.evidence?.liveWork?.[0].state, "working");
  o.put({ ...helper, activity: { terminal: 50 } });
  assertEquals(o.get("root")?.evidence?.liveWork, undefined);
  o.put({ ...helper, parentID: "other" });
  assertEquals(o.get("root")?.evidence?.liveWork, undefined);
});

test("a task keeps the same identity and permission grace across checkout boundaries", () => {
  const o = owner();
  o.put({ ...base, id: "parent", activity: { terminal: 10 } });
  o.roots(new Map([["parent", "task/review"]]));
  const child = {
    ...base,
    id: "helper",
    parentID: "parent",
    directory: "/other",
    activity: { permissions: keys("per_helper") },
  };
  o.put(child);
  o.mature();
  const get = () => o.states.get(entityKey("task", "task/review"));
  assertEquals(get()?.state, "blocked");
  assertEquals(get()?.cause, "permission");
  assertEquals(get()?.requests, [{ id: "per_helper" }]);
  o.entries.delete("helper");
  o.states.remove("helper");
  assertEquals(get()?.state, "finished");
});

test("the inbox publishes session entities with the snapshot and as lease patches", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db, () => 100),
    tasks: new Tasks(db),
    seen: new Seen(db, () => 100),
    finishes: new Finishes(db, () => 100),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const entry: IndexEntry = {
    ...base,
    digest: { state: "digesting", revision: 0, turns: {} },
  };
  const frames: ServerFrame[] = [];
  const stop = feature.listen((frame) => frames.push(frame));
  try {
    const quiet = { ...entry, id: "quiet" };
    index.reset([entry, quiet]);
    const key = entityKey("session", entry.id);
    assertEquals(feature.get().entities?.[key]?.state, "none");
    index.upsert({ ...entry, activity: { work: keys("run") } });
    await Promise.resolve();
    await Promise.resolve();
    const entityFrame = frames.find((frame) =>
      frame.t === "inbox.entities" && frame.entities?.[key] !== undefined
    );
    assertEquals(
      entityFrame?.t === "inbox.entities"
        ? entityFrame.entities?.[key]?.state
        : undefined,
      "working",
    );
    const terminal = 10;
    stores.finishes.observe(entry.id, terminal);
    stores.seen.acknowledge("alice", entry.id, terminal);
    const baseline = (await feature.baseline()).inbox.entities;
    assertEquals(baseline?.[key]?.state, "working");
    assertEquals(baseline?.[entityKey("session", quiet.id)]?.state, "none");

    // 2.155/D82: canonical live entities reach every view; marks stay leased.
    const view = { epoch: 0, crumbs: [], rows: [] };
    const leased = feature.get(view, new Set([entry.id]));
    assertEquals(leased.finishes, { [entry.id]: terminal });
    assertEquals(leased.seen, { [entry.id]: terminal });
    const unleased = feature.get(view, new Set());
    const published = Object.keys(unleased.entities ?? {});
    assertEquals(published.filter((key) => key.startsWith("session:")), [key]);
    assertEquals(unleased.entities?.[key], baseline?.[key]);
    assertEquals(published.includes(entityKey("global", "global")), true);
    assertEquals(unleased.finishes, {});
    assertEquals(unleased.seen, {});
  } finally {
    stop();
    feature.close();
    await db.close();
  }
});

test("the inbox leases one task identity independently of D8, and refreshes its state and membership", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const clock = new ManualClock();
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    clock,
  );
  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  const frames: ServerFrame[] = [];
  const stop = feature.listen((frame) => frames.push(frame));
  const views: ReturnType<InboxFeature["open"]>[] = [];
  const demands: { rows: string[]; epoch: number }[] = [];
  const snapshotEntries = index.snapshotEntries.bind(index);
  let populationReads = 0;
  index.snapshotEntries = () => {
    populationReads++;
    return snapshotEntries();
  };
  try {
    const task = stores.tasks.create("/p", "Task", ["parent"]);
    const quietTask = stores.tasks.create("/p", "Quiet", ["quiet"]);
    const parent = { ...base, id: "parent", activity: { terminal: 10 } };
    const quiet = { ...base, id: "quiet" };
    const child = {
      ...base,
      id: "child",
      directory: "/other",
      parentID: "parent",
      activity: { work: keys("run") },
    };
    index.reset([parent, quiet, child]);
    await settle();
    // Attended open tasks publish connection-wide without an open view; quiet
    // ("none") tasks stay excluded until a view lists their directory.
    assertEquals(
      Object.values(feature.get().entities ?? {}).filter((v) =>
        v.kind === "task"
      ).map((v) => [v.id, v.state]),
      [[taskEntityID("task", task.id), "finished"]],
    );
    assertEquals(
      feature.get().entities?.[
        entityKey("task", taskEntityID("task", quietTask.id))
      ],
      undefined,
    );
    for (const followParent of [false, true]) {
      const scope = {
        epoch: 0,
        directory: "/p",
        crumbs: [] as string[],
        rows: [] as string[],
        tasksFollowParent: followParent,
      };
      demands.push(scope);
      views.push(
        feature.open(
          () => scope,
          String(followParent),
          () => new Set(["parent", "child"]),
        ),
      );
    }
    await settle();
    const beforeRows = populationReads;
    demands[0].rows.push("parent");
    demands[0].epoch++;
    views[0].viewChanged?.();
    views[1].viewChanged?.();
    await settle();
    assertEquals(
      populationReads,
      beforeRows,
      "row-only scope changes cannot rebuild task membership",
    );
    const key = entityKey("task", taskEntityID("task", task.id));
    const get = () => feature.get().entities?.[key];
    // D78: both views publish the finished parent over the working helper.
    assertEquals(get()?.state, "finished");
    for (const view of views) {
      const frame = await view.snapshot!();
      assertEquals(
        frame?.t === "inbox.snapshot" && frame.inbox.entities?.[key]?.state,
        "finished",
      );
    }
    index.upsert({ ...child, activity: { permissions: keys("per_child") } });
    clock.runNext();
    await settle();
    assertEquals(get()?.state, "blocked");
    assertEquals(
      frames.some((frame) =>
        frame.t === "inbox.entities" &&
        frame.entities?.[key]?.state === "blocked"
      ),
      true,
    );
    index.upsert({ ...child, directory: "/p" });
    await settle();
    assertEquals(get()?.state, "finished");
    assertEquals(get()?.counts.unseen, 1);
    stores.tasks.close(task.id);
    await settle();
    assertEquals(stores.tasks.get(task.id).closed, true);
    assertEquals(get()?.state, "finished");
    assertEquals(
      feature.get().entities
        ?.[entityKey("task", taskEntityID("session", "parent"))]?.state,
      undefined,
    );
    assertEquals(
      feature.get().entities?.[entityKey("session", "parent")]?.state,
      "finished",
    );
    for (const view of views) view.close?.();
    views.length = 0;
    await settle();
    assertEquals(
      Object.values(feature.get().entities ?? {}).filter((v) =>
        v.kind === "task"
      ),
      [],
    );
  } finally {
    for (const view of views) view.close?.();
    stop();
    feature.close();
    await db.close();
  }
});

function summaries(marks: (id: string) => { seen: number; finish: number }) {
  const clock = new ManualClock();
  const owner = new ProjectSummaries(
    marks,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    clock,
  );
  owner.authority("current");
  owner.seed(["/repo", "/repo/tree"].map((directory) => ({
    directory,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    authority: "current" as const,
    topology: {
      repoID: "repo",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory === "/repo" ? {} : { parentDirectory: "/repo" }),
    },
  })));
  const state = (kind: "checkout" | "project" | "global", id: string) =>
    owner.states.get(entityKey(kind, id));
  return { owner, state, clock };
}
const row = (
  id: string,
  directory: string,
  activity: IndexMetadata["activity"],
  parentID?: string,
): IndexMetadata => ({
  ...base,
  id,
  directory,
  projectID: "repo",
  ...(parentID ? { parentID } : {}),
  activity,
});

test("2.61: two sessions working on newer runs stay green while keeping their unseen counts (D35/D69/D78)", () => {
  const { owner, state } = summaries(() => ({ seen: 10, finish: 0 }));
  owner.entry(row("main", "/repo", { terminal: 20, work: keys("shell") }));
  owner.entry(
    row("helper", "/repo", { terminal: 30, work: keys("run") }, "main"),
  );
  assertEquals(state("checkout", "/repo")?.state, "working");
  assertEquals(state("checkout", "/repo")?.counts.unseen, 2);
  assertEquals(state("project", "/repo")?.state, "working");
  assertEquals(state("project", "/repo")?.counts.unseen, 2);
  assertEquals(owner.values.get("/repo")?.status, "working");
  assertEquals(owner.values.get("/repo")?.unseenCount, 2);
  assertEquals(state("global", "global")?.counts, {
    blocked: 0,
    working: 2,
    finished: 0,
    unseen: 2,
  });
});

test("D78: a finished main lights the repository yellow while its helper is working", () => {
  const { owner, state } = summaries(() => ({ seen: 0, finish: 0 }));
  owner.entry(row("main", "/repo", {}));
  owner.entry(
    row("helper", "/repo/tree", { terminal: 5, work: keys("run") }, "main"),
  );
  assertEquals(state("project", "/repo")?.state, "working");
  owner.entry(row("main", "/repo", { terminal: 20 }));
  assertEquals(
    owner.states.get(entityKey("session", "main"))?.state,
    "finished",
  );
  assertEquals(
    owner.states.get(entityKey("session", "helper"))?.state,
    "working",
  );
  assertEquals(state("checkout", "/repo/tree")?.state, "working");
  assertEquals(state("project", "/repo")?.state, "finished");
  assertEquals(state("project", "/repo")?.counts.finished, 1);
  assertEquals(owner.values.get("/repo")?.status, "finished");
  // Moving out of a checkout moves its contribution, nothing is rescanned.
  owner.remove("helper");
  assertEquals(state("checkout", "/repo/tree")?.state, "none");
  assertEquals(state("project", "/repo")?.state, "finished");
  assertEquals(state("project", "/repo")?.previous, "working");
});

test("a fresh location form blocks its checkout and project with cause form", () => {
  const { owner, state } = summaries(() => ({ seen: 0, finish: 0 }));
  owner.entry(row("main", "/repo/tree", { work: keys("run") }));
  owner.locationForms({ "/repo/tree": 1 });
  assertEquals(state("checkout", "/repo/tree")?.state, "blocked");
  assertEquals(state("checkout", "/repo/tree")?.cause, "form");
  assertEquals(state("project", "/repo")?.state, "blocked");
  assertEquals(state("project", "/repo")?.cause, "form");
  assertEquals(owner.values.get("/repo")?.status, "blocked");
  owner.locationForms({});
  assertEquals(state("project", "/repo")?.state, "working");
});

test("an aggregate blocked only by permissions shares their grace cause", () => {
  const { owner, state, clock } = summaries(() => ({ seen: 0, finish: 0 }));
  const asking = row("a", "/repo", { permissions: keys("per_1") });
  owner.entry({ ...asking, attention: { ...base.attention, permissions: 1 } });
  clock.runNext();
  assertEquals(state("project", "/repo")?.cause, "permission");
  assertEquals(state("global", "global")?.cause, "permission");
  assertEquals(state("project", "/repo")?.requests, [{ id: "per_1" }]);
  // An equal-count replacement is a new identity, so its grace starts anew.
  owner.entry({
    ...row("a", "/repo", { permissions: keys("per_2") }),
    attention: { ...base.attention, permissions: 1 },
  });
  assertEquals(state("project", "/repo")?.requests, undefined);
  clock.runNext();
  assertEquals(state("project", "/repo")?.requests, [{ id: "per_2" }]);
  assertEquals(state("checkout", "/repo")?.requests, [{ id: "per_2" }]);
  owner.entry(row("b", "/repo", { inputs: keys("que_1") }));
  assertEquals(state("project", "/repo")?.state, "blocked");
  assertEquals(state("project", "/repo")?.cause, undefined);
  assertEquals(state("project", "/repo")?.requests, undefined);
});

test("2.265 addendum 1: a received operation does not replace session work", () => {
  const o = owner();
  const entry = {
    ...base,
    activity: { terminal: 5, outcome: "succeeded" as const },
  };
  o.put(entry, 5);
  assertEquals(o.get("s")?.state, "none");
  o.states.operation("s", "working");
  o.put(entry, 5);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.evidence?.work, false);
  assertEquals(o.get("s")?.counts.working, 0);
  // Only real work, not an operation, can mask an older unseen finish.
  o.put({ ...entry, activity: { ...entry.activity, terminal: 6 } }, 5);
  assertEquals(o.get("s")?.counts.unseen, 1);
  assertEquals(o.get("s")?.state, "finished");
  // An operation waiting for input is immediate, never graced as a permission.
  o.states.operation("s", "blocked");
  o.put({
    ...entry,
    activity: { ...entry.activity, permissions: keys("per_1") },
  }, 5);
  assertEquals(o.get("s")?.state, "blocked");
  assertEquals(o.get("s")?.cause, "operation");
  o.states.operation("s");
  o.put(entry, 5);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("s")?.previous, "blocked");
});

test("2.265 addendum 1: the inbox borrows operation blockers but not operation work", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db, () => 100),
    tasks: new Tasks(db),
    seen: new Seen(db, () => 100),
    finishes: new Finishes(db, () => 100),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const operations = new Map<string, "working" | "blocked">([["s", "working"]]);
  let notify = (_id: string) => {};
  try {
    index.reset([base]);
    feature.operationAttention(
      (target) => operations.get(target.id),
      () => [...operations.keys()].map((id) => ({ kind: "session", id })),
      (changed) => {
        notify = (id) => changed({ kind: "session", id });
        return () => {};
      },
    );
    const key = entityKey("session", "s");
    assertEquals(feature.get().entities?.[key]?.state, "none");
    assertEquals(feature.get().entities?.[key]?.evidence?.work, false);
    operations.set("s", "blocked");
    notify("s");
    assertEquals(feature.get().entities?.[key]?.cause, "operation");
    operations.delete("s");
    notify("s");
    assertEquals(feature.get().entities?.[key]?.state, "none");
  } finally {
    feature.close();
    await db.close();
  }
});

test("D78: an unseen finish beats a working checkout operation but not its blocker", () => {
  const { owner, state } = summaries(() => ({ seen: 0, finish: 0 }));
  owner.entry(row("main", "/repo", { terminal: 5 }));
  owner.states.checkoutOperation("/repo/tree", "working");
  owner.touch("/repo/tree");
  assertEquals(state("checkout", "/repo/tree")?.state, "working");
  assertEquals(state("project", "/repo")?.state, "finished");
  assertEquals(owner.values.get("/repo/tree")?.status, "working");
  owner.states.checkoutOperation("/repo/tree", "blocked");
  assertEquals(state("project", "/repo")?.state, "blocked");
  assertEquals(state("project", "/repo")?.cause, "operation");
  owner.states.checkoutOperation("/repo/tree");
  owner.touch("/repo/tree");
  assertEquals(state("project", "/repo")?.state, "finished");
  assertEquals(owner.values.get("/repo/tree")?.status, "none");
});

test("D78: a working checkout operation keeps a yellow leaf out of Archived", () => {
  const { states, put } = owner();
  const checkout = () => states.get(entityKey("checkout", "/p"));
  const archive = () => states.get(entityKey("archive", "p"));
  states.placement({
    directory: "/p",
    archived: true,
    availability: "removed",
    topology: { repoID: "p", canonicalRoot: "/repo", leafDirectory: "/p" },
  });
  states.member(base.id, "/p");
  put({ ...base, activity: { terminal: 10 } });
  assertEquals(archive()?.state, "finished");
  states.checkoutOperation("/p", "working");
  assertEquals(checkout()?.state, "finished");
  assertEquals(archive()?.state, "none");
  states.checkoutOperation("/p");
  assertEquals(archive()?.state, "finished");
});

function contributingRollupFixture() {
  let listings = 0;
  const o = owner(undefined, () => listings++);
  const root = "/wakaba",
    live = "/wakaba.goodies-look",
    archived = "/wakaba.home-domains-look";
  const placement = (directory: string, isArchived: boolean) =>
    o.states.placement({
      directory,
      archived: isArchived,
      availability: isArchived ? "removed" : "present",
      topology: {
        repoID: "wakaba",
        canonicalRoot: root,
        leafDirectory: directory,
      },
    });
  for (const directory of [root, live, archived]) {
    placement(directory, directory === archived);
    o.states.project(directory, [directory]);
  }
  o.states.project(root, [root, live, archived]);
  o.states.programs(new Map([["program", [root]]]));
  for (const [directory, count] of [[live, 3], [archived, 1]] as const) {
    for (let i = 0; i < count; i++) {
      const id = `${directory}-${i}`;
      o.states.member(id, directory);
      o.put({ ...base, id, directory, activity: { terminal: 10 } });
    }
  }
  const unseen = (kind: "project" | "program" | "archive", id: string) =>
    o.states.get(entityKey(kind, id))?.counts.unseen;
  return {
    ...o,
    root,
    live,
    archived,
    placement,
    unseen,
    listings: () => listings,
  };
}

test("projectLeaves keeps archived finishes exclusively in archive rollups and lifts live work immediately", () => {
  const o = contributingRollupFixture();
  assertEquals(o.states.projectLeaves(o.root), [o.root, o.live]);
  assertEquals(o.states.projectLeaves(o.archived), [o.archived]);
  assertEquals(o.unseen("project", o.root), 3);
  assertEquals(o.unseen("program", "program"), 3);
  assertEquals(o.unseen("project", o.archived), 1);
  assertEquals(o.unseen("archive", "wakaba"), 1);
  const revision = o.states.listingRevision, listings = o.listings();
  o.states.checkoutOperation(o.archived, "working");
  assertEquals(o.states.projectLeaves(o.root), [o.root, o.live, o.archived]);
  assertEquals(o.unseen("project", o.root), 4);
  assertEquals(o.unseen("program", "program"), 4);
  assertEquals(o.unseen("archive", "wakaba"), 0);
  assertEquals(o.states.listingRevision > revision, true);
  assertEquals(o.listings() > listings, true);
  o.states.checkoutOperation(o.archived);
  assertEquals(o.unseen("project", o.root), 3);
  assertEquals(o.unseen("archive", "wakaba"), 1);
});

for (const packet of [false, true]) {
  test(`placement and drop detach before archive refresh (packet: ${packet})`, () => {
    const o = contributingRollupFixture();
    const apply = (action: () => void) =>
      packet ? o.states.publicationPacket(action) : action();
    const listings = o.listings();
    apply(() => o.placement(o.live, true));
    assertEquals(o.unseen("project", o.root), 0);
    assertEquals(o.unseen("archive", "wakaba"), 4);
    assertEquals(o.listings() > listings, true);
    const revision = o.states.listingRevision;
    apply(() => o.states.drop(o.archived));
    assertEquals(o.states.projectLeaves(o.root), [o.root]);
    assertEquals(o.unseen("project", o.root), 0);
    assertEquals(o.unseen("program", "program"), 0);
    assertEquals(o.unseen("archive", "wakaba"), 3);
    assertEquals(o.states.listingRevision > revision, true);
    // Subsequent checkout updates cannot reattach a dropped child.
    o.states.checkout(o.archived, 0);
    assertEquals(o.unseen("project", o.root), 0);
  });
  test(`drop live child refreshes parent and listing (packet: ${packet})`, () => {
    const o = contributingRollupFixture();
    const revision = o.states.listingRevision, listings = o.listings();
    const drop = () => o.states.drop(o.live);
    if (packet) o.states.publicationPacket(drop);
    else drop();
    assertEquals(o.states.projectLeaves(o.root), [o.root]);
    assertEquals(o.unseen("project", o.root), 0);
    assertEquals(o.unseen("program", "program"), 0);
    assertEquals(o.states.listingRevision > revision, true);
    assertEquals(o.listings() > listings, true);
  });
}

test("idle archive placement notifies listing even without entity upserts", () => {
  const o = contributingRollupFixture();
  o.states.checkout("/idle", 0);
  o.states.project(o.root, [o.root, o.live, o.archived, "/idle"]);
  o.published.length = 0;
  const listings = o.listings();
  o.states.publicationPacket(() => o.placement("/idle", true));
  assertEquals(o.published, []);
  assertEquals(o.listings(), listings + 1);
});

test("a deleted member stops counting toward its project's unseen finishes", () => {
  const { owner, state } = summaries(() => ({ seen: 0, finish: 0 }));
  const child = row("child", "/repo", { terminal: 10 }, "parent");
  owner.entry(row("parent", "/repo", {}));
  owner.entry(child);
  assertEquals(state("project", "/repo")?.counts.unseen, 1);
  assertEquals(state("project", "/repo")?.state, "finished");
  owner.entry({ ...child, deleted: { at: 11, how: "provider" } });
  assertEquals(state("project", "/repo")?.counts.unseen, 0);
  assertEquals(state("project", "/repo")?.state, "none");
  assertEquals(owner.values.get("/repo")?.unseenCount, 0);
});
test("D79: project and task retain the oldest current native run, not the last update", () => {
  const o = owner();
  const task = "task/review", project = "/p", other = "other";
  o.states.project(project, [project]);
  o.roots(new Map([[base.id, task], [other, task]]));
  const update = (id: string, start?: number) => {
    o.put({
      ...base,
      id,
      activity: {
        work: start === undefined ? keys() : {
          ...keys(id),
          items: [{
            id,
            kind: "execution",
            label: "Execution",
            title: id,
            startedAt: start,
          }],
        },
      },
    });
    o.states.member(id, project);
  };
  const starts = () => [
    o.states.get(entityKey("task", task))?.runStartedAt,
    o.states.get(entityKey("project", project))?.runStartedAt,
  ];
  update(base.id, 60_000);
  update(other, 90_000);
  assertEquals(starts(), [60_000, 60_000]);
  update(base.id);
  assertEquals(starts(), [90_000, 90_000]);
  update(other);
  assertEquals(starts(), [undefined, undefined]);
});

test("D79: shell-only work supplies its live clock to its checkout, project and task", () => {
  const o = owner();
  const helper = {
    ...base,
    id: "helper",
    directory: "/other",
    parentID: base.id,
  };
  const task = taskEntityID("session", base.id);
  o.states.project("/repo", ["/p", "/other"]);
  o.states.project("/other", ["/other"]);
  o.states.member(base.id, "/p");
  o.states.member(helper.id, "/other");
  o.put(helper);
  const oldest = {
    id: "shell-a",
    kind: "shell",
    label: "Shell",
    title: "A",
    startedAt: 10,
    command: "python3 job.py",
    stalledSince: 50,
  } as const;
  const newest = { ...oldest, id: "shell-b", startedAt: 30 };
  const execution = {
    ...oldest,
    id: "run",
    kind: "execution",
    startedAt: 20,
  } as const;
  const update = (ids: string[], fresh = true) => {
    o.put({
      ...base,
      activity: {
        terminal: 5,
        work: { keys: ids, items: [oldest, newest, execution], fresh },
      },
    }, 5);
  };
  const locations = [
    ["task", task],
    ["checkout", "/p"],
    ["project", "/repo"],
  ] as const;
  const starts = () =>
    locations.map(([kind, id]) =>
      o.states.get(entityKey(kind, id))?.runStartedAt
    );

  update([oldest.id, newest.id]);
  assertEquals(o.get(base.id)?.state, "working");
  assertEquals(o.get(base.id)?.evidence?.nativeRun, undefined);
  assertEquals(o.get(base.id)?.evidence?.run, undefined);
  assertEquals(o.get(base.id)?.shells?.items, [
    {
      id: oldest.id,
      label: oldest.label,
      title: oldest.title,
      startedAt: oldest.startedAt,
      command: oldest.command,
      stalledSince: oldest.stalledSince,
    },
    {
      id: newest.id,
      label: newest.label,
      title: newest.title,
      startedAt: newest.startedAt,
      command: newest.command,
      stalledSince: newest.stalledSince,
    },
  ]);
  assertEquals(o.get(helper.id)?.state, "none");
  assertEquals(starts(), [10, 10, 10]);
  update([oldest.id, execution.id, newest.id]);
  assertEquals(starts(), [10, 10, 10]);
  update([execution.id, newest.id]);
  assertEquals(starts(), [20, 20, 20]);
  update([newest.id]);
  assertEquals(starts(), [30, 30, 30]);
  update([newest.id], false);
  assertEquals(starts(), [undefined, undefined, undefined]);
  assertEquals(o.get(base.id)?.state, "none");
});

test("D84: task ancestry does not carry checkout work into another project", () => {
  const o = owner();
  const helper = {
    ...base,
    id: "helper",
    directory: "/other",
    parentID: base.id,
  };
  const task = taskEntityID("session", base.id);
  o.states.project("/main", ["/p", "/clone"]);
  o.states.project("/other", ["/other"]);
  o.states.programs(new Map([["both", ["/main", "/other"]]]));
  o.states.member(base.id, "/p");
  o.states.member(helper.id, "/other");
  o.put(helper);
  const shell = {
    ...base,
    activity: {
      work: {
        ...keys("monitor"),
        items: [{
          id: "monitor",
          kind: "shell",
          label: "Shell",
          title: "Monitor",
          startedAt: 50,
        }],
      },
    },
  } as const;
  o.put(shell);
  const get = (kind: EntityState["kind"], id: string) =>
    o.states.get(entityKey(kind, id));
  assertEquals(o.states.taskOf(helper.id), task);
  assertEquals([...o.states.listed("/other")], [task]);
  assertEquals(get("task", task)?.state, "working");
  assertEquals(get("project", "/main")?.state, "working");
  assertEquals(get("project", "/main")?.runStartedAt, 50);
  assertEquals(get("checkout", "/other")?.state, "none");
  assertEquals(get("project", "/other")?.state, "none");
  assertEquals(get("project", "/other")?.runStartedAt, undefined);
  assertEquals(get("program", "both")?.counts.working, 1);
  o.states.member(base.id, "/clone");
  assertEquals(get("checkout", "/p")?.state, "none");
  assertEquals(get("project", "/main")?.counts.working, 1);
  o.states.member(base.id, "/other");
  assertEquals(get("project", "/main")?.state, "none");
  assertEquals(get("project", "/other")?.counts.working, 1);
  o.entries.delete(base.id);
  o.states.member(base.id);
  o.states.remove(base.id);
  assertEquals(get("project", "/other")?.state, "none");
  assertEquals(get("program", "both")?.counts.working, 0);
});

test("2.283: explicit task owner counts each live helper once across checkout and assignment changes", () => {
  const { states, put, roots, get, published } = owner();
  const task = "task/review";
  const assign = (directory: string) =>
    roots(new Map([[base.id, task]]), directory);
  const entity = (kind: EntityState["kind"], id: string) =>
    states.get(entityKey(kind, id));
  const project = (directory: string) => entity("project", directory);
  const counts = () =>
    ["/owner", "/foreign", "/listed"].map((directory) =>
      project(directory)?.counts.working
    );
  states.project("/owner", ["/p", "/sibling"]);
  states.project("/foreign", ["/foreign"]);
  states.project("/listed", ["/listed"]);
  put(base);
  states.member(base.id, "/p");
  const helper = {
    ...base,
    id: "helper",
    parentID: base.id,
    directory: "/foreign",
  };
  const idle = { ...helper, id: "idle", directory: "/listed" };
  put(idle);
  states.member(idle.id, idle.directory);
  states.member(helper.id, helper.directory);
  const activity: IndexMetadata["activity"] = {
    work: {
      ...keys("run"),
      items: [{
        id: "run",
        kind: "execution",
        label: "Run",
        title: "Run",
        startedAt: 50,
      }],
    },
  };
  put({ ...helper, activity });
  assertEquals(counts(), [0, 1, 0]);
  assign("/owner");
  assertEquals(counts(), [1, 1, 0]);
  assertEquals(
    project("/owner")?.runStartedAt,
    entity("task", task)?.runStartedAt,
  );
  assertEquals(project("/owner")?.runStartedAt, 50);
  assertEquals(get(base.id)?.state, "none");
  assertEquals(entity("checkout", "/p")?.state, "none");
  assertEquals([...states.listed("/listed")], [task]);

  states.member(helper.id, "/sibling");
  assertEquals(counts(), [1, 0, 0]);
  states.member(helper.id, "/foreign");
  assertEquals(counts(), [1, 1, 0]);
  states.project("/owner", ["/p", "/foreign"]);
  assertEquals(counts(), [1, 1, 0]);
  states.project("/owner", ["/p"]);
  assertEquals(counts(), [1, 1, 0]);
  assign("/listed");
  assertEquals(counts(), [0, 1, 1]);
  assign("/owner");
  assertEquals(counts(), [1, 1, 0]);

  // A packet changing several helpers emits only the final owning-project rollup.
  const withPty = { ...helper, id: "pty-helper" };
  states.terminalOwners({
    counts: {
      ownedSessions: new Map([[withPty.id, 1]]),
      sessions: new Map([[withPty.id, 1]]),
      checkouts: new Map([[withPty.directory, 1]]),
    },
    runningIDs: (id) => id === withPty.id ? [7] : [],
  });
  states.member(withPty.id, withPty.directory);
  states.checkout(withPty.directory, 0, 1);
  const ownerUpserts = () =>
    published.flatMap(({ upserts }) => upserts).filter(
      (state) => state.kind === "project" && state.id === "/owner",
    ).map((state) => state.counts.working);
  published.length = 0;
  states.publicationPacket(() => {
    put({ ...idle, activity });
    put(withPty);
  });
  assertEquals(counts(), [2, 1, 1]);
  assertEquals(ownerUpserts(), [2]);
  assertEquals(project("/owner")?.dependencies, undefined);
  assertEquals(project("/foreign")?.dependencies, 1);
  assertEquals(get(withPty.id)?.state, "none");

  published.length = 0;
  states.publicationPacket(() => {
    put({ ...helper, activity: { terminal: 80 } });
    put(idle);
  });
  assertEquals(ownerUpserts(), [0]);
  assertEquals(counts(), [0, 0, 0]);
  assertEquals(project("/owner")?.state, "none");
  assertEquals(project("/owner")?.counts.unseen, 0);
  assertEquals(project("/foreign")?.state, "finished");
  assertEquals(entity("task", task)?.state, "finished");
});

test("D69/D70: one task spans checkouts and a project counts it once", () => {
  const o = owner();
  const get = (kind: EntityState["kind"], id: string) =>
    o.states.get(entityKey(kind, id));
  o.states.project("/repo", ["/p", "/other"]);
  o.put(base);
  o.roots(new Map([["s", "task/review"]]));
  o.states.member("s", "/p");
  o.states.member("helper", "/other");
  const helper = {
    ...base,
    id: "helper",
    parentID: "s",
    directory: "/other",
    activity: { work: keys("run") },
  };
  o.put(helper);
  assertEquals(o.get("s")?.state, "none");
  assertEquals(o.get("helper")?.state, "working");
  assertEquals(get("checkout", "/p")?.state, "none");
  for (
    const [kind, id] of [
      ["task", "task/review"],
      ["checkout", "/other"],
      ["project", "/repo"],
    ] as const
  ) {
    assertEquals(get(kind, id)?.state, "working");
    assertEquals(get(kind, id)?.counts.working, 1);
  }
  const terminal = {
    ...base,
    id: "old",
    parentID: "s",
    activity: { terminal: 51 },
  };
  o.states.member(terminal.id, "/p");
  o.put(terminal);
  assertEquals(get("task", "task/review")?.state, "finished", "D78");
  assertEquals(get("project", "/repo")?.counts.finished, 1);
  o.put({ ...terminal, activity: { inputs: keys("q") } });
  assertEquals(get("task", "task/review")?.state, "blocked");
  assertEquals(get("project", "/repo")?.counts.blocked, 1);
});

test("D70: moving a parent moves its entire subtree, and unlinking retires the old task", () => {
  const o = owner();
  const get = (id: string) => o.states.get(entityKey("task", id));
  const local = () => o.states.get(entityKey("project", "/other"));
  o.states.project("/other", []);
  o.states.member("d", "/other");
  o.put({ ...base, id: "a" });
  o.put({ ...base, id: "b" });
  const child = { ...base, id: "c", parentID: "a" };
  o.put(child);
  o.put({
    ...base,
    id: "d",
    directory: "/other",
    parentID: "c",
    activity: { work: keys("run") },
  });
  assertEquals(get("session/a")?.counts.working, 1);
  assertEquals(get("session/b")?.counts.working, 0);
  o.put({ ...child, parentID: "b" });
  assertEquals(get("session/a")?.counts.working, 0);
  assertEquals(get("session/b")?.counts.working, 1);
  assertEquals(local()?.counts.working, 1);
  assertEquals([...o.states.listed("/other")], ["session/b"]);
  o.roots(new Map([["b", "task/review"]]));
  assertEquals(get("session/b"), undefined);
  assertEquals(get("task/review")?.counts.working, 1);
  o.entries.delete("c");
  o.states.remove("c");
  assertEquals(get("task/review")?.counts.working, 0);
  assertEquals(o.get("d")?.state, "working");
  assertEquals(get("session/d"), undefined);
  assertEquals(local()?.counts.working, 1);
  assertEquals([...o.states.listed("/other")], ["pending/d"]);
});
test("D66/D58/D78/D81: one task publishes its ordered non-root dispositions", () => {
  const o = owner();
  o.put(base);
  const put = (
    n: number,
    activity: IndexMetadata["activity"],
    parentID = "s",
  ) =>
    o.put({
      ...base,
      id: `helper-${n}`,
      parentID,
      directory: n === 1 ? "/other" : base.directory,
      timeCreated: n,
      activity,
    });
  const running = (startedAt: number) => ({
    work: {
      ...keys("run"),
      items: [{
        id: "run",
        kind: "execution" as const,
        label: "Execution",
        title: "Run",
        startedAt,
      }],
    },
  });
  put(0, running(10));
  put(1, running(20));
  put(2, { ...running(30), inputs: keys("q") });
  put(3, running(15));
  put(3, { terminal: 50 });
  put(4, { terminal: 60 });
  put(5, {
    terminal: 70,
    outcome: "failed",
    delivered: { parentID: "s", receipt: "result", terminal: 70 },
  });
  put(6, { terminal: 80, outcome: "failed" }, "helper-0");
  const task = () => o.states.get(entityKey("task", "session/s"));
  assertEquals(task()?.helpers, {
    counts: { running: 2, needsYou: 2, finished: 2 },
    lamps: {
      all: { state: "blocked" },
      groups: {
        running: { state: "working" },
        needsYou: { state: "blocked" },
        finished: { state: "finished" },
      },
    },
    ids: [
      "helper-2",
      "helper-6",
      "helper-4",
      "helper-3",
      "helper-0",
      "helper-1",
    ],
  });
  assertEquals(o.get("s")?.evidence?.helper, undefined);
  assertEquals(o.get("helper-2")?.evidence?.helper, "needsYou");
  assertEquals(o.get("helper-5")?.state, "none");
  assertEquals(o.get("helper-5")?.evidence?.helper, undefined);
  assertEquals(o.get("helper-6")?.evidence?.helper, "needsYou");
  put(1, running(5));
  assertEquals(task()?.helpers?.ids.slice(-2), ["helper-1", "helper-0"]);
});

test("restoredFinish credits open-task entity and listing immediately before hydration, and removal, promotion, or task close reverses both cleanly", () => {
  const entries = new Map<string, IndexMetadata>();
  const closedTasks = new Set<string>();
  const published: { upserts: EntityState[]; removals: string[] }[] = [];
  const family = {
    getMetadata: (id: string) => entries.get(id),
    ancestors: () => [],
    descendants: (id: string) => new Set([id]),
  };
  const states = new EntityStates(
    new SessionSupervision(),
    family,
    (upserts, removals) =>
      published.push({ upserts: [...upserts], removals: [...removals] }),
    new ManualClock(),
    undefined,
    () => undefined,
    (id) =>
      id === "s-open" || id === "s-close"
        ? {
          kind: "assigned",
          taskID: id === "s-open" ? "t-open" : "t-close",
          taskDirectory: "/repo",
          rootID: id,
        }
        : undefined,
    () => "/repo",
    (taskID) => closedTasks.has(taskID),
    () => true,
  );
  states.project("/repo", ["/repo"]);
  const projectKey = entityKey("project", "/repo");
  const openTaskID = taskEntityID("task", "t-open");
  const openTaskKey = entityKey("task", openTaskID);
  const closeTaskID = taskEntityID("task", "t-close");
  const closeTaskKey = entityKey("task", closeTaskID);

  // 1. Pre-hydration restoredFinish turns BOTH project and task yellow + lists task.
  assertEquals(states.restoredFinish("s-open", "/repo"), ["/repo"]);
  states.checkout("/repo", 0);
  assertEquals(states.get(projectKey)?.state, "finished");
  assertEquals(states.get(projectKey)?.counts.unseen, 1);
  assertEquals(states.get(openTaskKey)?.state, "finished");
  assertEquals(states.get(openTaskKey)?.counts.unseen, 1);
  assertEquals([...states.listed("/repo")], [openTaskID]);

  // Idempotent repeat does not double-count.
  assertEquals(states.restoredFinish("s-open", "/repo"), []);
  assertEquals(states.get(openTaskKey)?.counts.unseen, 1);

  // 2. Explicit removal reverses both checkout and task tallies + listing.
  assertEquals(states.restoredFinish("s-open"), ["/repo"]);
  states.checkout("/repo", 0);
  assertEquals(states.get(projectKey)?.state, "none");
  assertEquals(states.get(projectKey)?.counts.unseen, 0);
  assertEquals(states.get(openTaskKey), undefined);
  assertEquals([...states.listed("/repo")], []);

  // 3. Direct promotion to live supervision (unseen -> no double count; seen -> clears both).
  assertEquals(states.restoredFinish("s-open", "/repo"), ["/repo"]);
  states.checkout("/repo", 0);
  assertEquals(states.get(openTaskKey)?.state, "finished");
  const liveUnseen: IndexMetadata = {
    ...base,
    id: "s-open",
    directory: "/repo",
    activity: { terminal: 100, outcome: "succeeded" },
  };
  entries.set(liveUnseen.id, liveUnseen);
  states.member(liveUnseen.id, "/repo");
  states.session(liveUnseen, 0, 100);
  assertEquals(states.get(projectKey)?.state, "finished");
  assertEquals(states.get(projectKey)?.counts.unseen, 1);
  assertEquals(states.get(openTaskKey)?.state, "finished");
  assertEquals(states.get(openTaskKey)?.counts.unseen, 1);

  // Marking seen clears both cleanly.
  states.session(liveUnseen, 100, 100);
  assertEquals(states.get(projectKey)?.state, "none");
  assertEquals(states.get(projectKey)?.counts.unseen, 0);
  assertEquals(states.get(openTaskKey)?.state, "none");
  assertEquals(states.get(openTaskKey)?.counts.unseen, 0);

  // 4. Task close while unhydrated reverses both checkout and task tallies cleanly.
  assertEquals(states.restoredFinish("s-close", "/repo"), ["/repo"]);
  states.checkout("/repo", 0);
  assertEquals(states.get(projectKey)?.state, "finished");
  assertEquals(states.get(closeTaskKey)?.state, "finished");
  closedTasks.add("t-close");
  states.membershipChanged(["s-close"]);
  assertEquals(states.get(projectKey)?.state, "none");
  assertEquals(states.get(projectKey)?.counts.unseen, 0);
  assertEquals(states.get(closeTaskKey), undefined);
  assertEquals([...states.listed("/repo")], [openTaskID]);
});

test("publicationPacket coalesces repeated #placeArchive updates for 50 archived worktrees into one archive publication", () => {
  const published: { upserts: EntityState[]; removals: string[] }[] = [];
  const entries = new Map<string, IndexMetadata>();
  const states = new EntityStates(
    new SessionSupervision(),
    {
      getMetadata: (id) => entries.get(id),
      ancestors: () => [],
      descendants: (id) => new Set([id]),
    },
    (upserts, removals) =>
      published.push({ upserts: [...upserts], removals: [...removals] }),
    new ManualClock(),
  );
  const count = 50;
  for (let i = 0; i < count; i++) {
    const dir = `/repo.w${i}`;
    const entry: IndexMetadata = {
      ...base,
      id: `s-${i}`,
      directory: dir,
      projectID: "r1",
      activity: { terminal: 100 + i, outcome: "succeeded" },
    };
    entries.set(entry.id, entry);
    states.member(entry.id, dir);
    states.session(entry, 0, 100 + i);
  }
  published.length = 0;

  states.publicationPacket(() => {
    for (let i = 0; i < count; i++) {
      const dir = `/repo.w${i}`;
      states.placement({
        directory: dir,
        availability: "removed",
        archived: true,
        topology: {
          repoID: "r1",
          group: "repo:r1",
          canonicalRoot: "/repo",
          leafDirectory: dir,
          parentDirectory: "/repo",
        },
      });
    }
  });

  const archiveUpserts = published.flatMap(({ upserts }) => upserts).filter((
    state,
  ) => state.kind === "archive" && state.id === "r1");
  assertEquals(archiveUpserts.length, 1);
  assertEquals(archiveUpserts[0].counts.finished, count);
  assertEquals(archiveUpserts[0].counts.unseen, count);
  assertEquals(
    states.get(entityKey("archive", "r1"))?.counts.finished,
    count,
  );
});
