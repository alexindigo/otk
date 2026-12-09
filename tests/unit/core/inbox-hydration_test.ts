// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  type HydrationAuthority,
  hydrationGroupKey,
  type HydrationRecord,
  type HydrationRecordKey,
  InboxHydration,
} from "../../../core/features/inbox-hydration.ts";
import {
  type HydrationCheckParams,
  type HydrationCheckResult,
  type HydrationPage,
  HydrationParamsError,
  type HydrationScope,
  hydrationScopeKey,
} from "@otk/protocol";

const project = "/p";
const other = "/other";
const catalog = { kind: "programsAndProjects" } as const;
const projectTasks = { kind: "projectTasks", project } as const;
const otherTasks = { kind: "projectTasks", project: other } as const;
const taskSessions = { kind: "taskSessions", task: "t1" } as const;
const recent = { kind: "recentSessions", project, n: 5 } as const;
const otherRecent = { kind: "recentSessions", project: other, n: 5 } as const;
const tasksPage = { kind: "tasksPage", project, size: 2 } as const;

function membership(scope: HydrationScope, orderKey: string) {
  return { group: hydrationGroupKey(scope), orderKey };
}

function task(
  id: string,
  order: string,
  dir = project,
  name = id,
): HydrationRecord {
  return {
    kind: "task",
    id,
    instance: null,
    updatedAt: 1,
    value: { task: { id, directory: dir, name, order: 0, sessions: [] } },
    memberships: [membership({ kind: "projectTasks", project: dir }, order)],
  };
}

function session(
  id: string,
  order: string,
  referencedTask = "t1",
  inRecent: Extract<HydrationScope, { kind: "recentSessions" }> = recent,
): HydrationRecord {
  return {
    kind: "session",
    id,
    instance: "admitting-instance",
    updatedAt: 2,
    value: {
      session: {
        id,
        directory: inRecent.project,
        projectID: inRecent.project,
        title: id,
        timeCreated: 0,
        timeUpdated: 2,
        archived: false,
        status: "idle",
        attention: {
          questions: 0,
          permissions: 0,
          childQuestions: 0,
          childPermissions: 0,
        },
      },
    },
    memberships: [
      membership(inRecent, order),
      membership({ kind: "taskSessions", task: referencedTask }, order),
    ],
    referencedTask,
  };
}

function keyOf({ kind, id }: HydrationRecordKey): string {
  return `${kind}:${id}`;
}

function page(result: HydrationCheckResult, i = 0): HydrationPage {
  const row = result.results[i];
  assert(row.kind === "changed", `Expected changed, got ${row.kind}`);
  return row.page;
}

class Fixture {
  records = new Map<string, HydrationRecord>();
  reads: string[] = [];
  queue = new Set<() => void>();
  iteratorStarts = 0;
  iteratorCloses = 0;
  cancels = 0;
  authorities = new Map<string, HydrationAuthority>();
  cut: HydrationPage["asOf"] = {
    inbox: { generation: "one", revision: 0 },
    indexRevision: 0,
    summary: 0,
  };
  service: InboxHydration;

  constructor(sliceRows: number, records: HydrationRecord[]) {
    for (const record of records) this.records.set(keyOf(record), record);
    this.service = new InboxHydration({
      sliceRows,
      rows: () => this.keys(),
      record: (key) => {
        this.reads.push(keyOf(key));
        return this.records.get(keyOf(key));
      },
      authority: (scope) =>
        this.authorities.get(hydrationScopeKey(scope)) ?? "current",
      cut: () => this.cut,
      schedule: (step) => {
        this.queue.add(step);
        return () => {
          this.cancels++;
          this.queue.delete(step);
        };
      },
    });
  }

  *keys(): IterableIterator<HydrationRecordKey> {
    this.iteratorStarts++;
    try {
      for (const { kind, id } of this.records.values()) yield { kind, id };
    } finally {
      this.iteratorCloses++;
    }
  }

  put(record: HydrationRecord): void {
    this.records.set(keyOf(record), record);
    this.cut.inbox.revision++;
    this.service.changed(record);
  }

  remove(key: HydrationRecordKey): void {
    this.records.delete(keyOf(key));
    this.cut.inbox.revision++;
    this.service.changed(key);
  }

  check(scope: HydrationScope, validator?: string, signal?: AbortSignal) {
    return this.service.check({ scopes: [{ scope, validator }] }, signal);
  }

  step(): void {
    const next = this.queue.values().next();
    assert(!next.done, "Expected a scheduled work turn");
    this.queue.delete(next.value);
    next.value();
  }

  drain(): void {
    while (this.queue.size) this.step();
  }

  async warm(scope: HydrationScope = projectTasks): Promise<void> {
    const result = await this.check(scope);
    assertEquals(result.results, [{ kind: "unconfirmed", scope }]);
    this.drain();
    this.reads = [];
  }
}

Deno.test("Inbox hydration exact order, shape and deduplicated recent task projection", async () => {
  const f = new Fixture(30, [
    session("late", "30"),
    session("middle", "20", "t2"),
    session("first", "10"),
    task("t1", "30"),
    task("t2", "10"),
    {
      kind: "project",
      id: "shared",
      instance: null,
      updatedAt: 1,
      value: {
        project: {
          directory: project,
          added: true,
          inactive: false,
          lastVisit: 0,
        },
      },
      memberships: [membership(catalog, "20")],
    },
    {
      kind: "program",
      id: "shared",
      instance: null,
      updatedAt: 1,
      value: {
        program: { id: "shared", name: "program", named: true, origin: "user" },
      },
      memberships: [membership(catalog, "10")],
    },
  ]);
  await f.warm();
  const scopes = [catalog, projectTasks, taskSessions, recent, tasksPage];
  const result = await f.service.check({
    scopes: scopes.map((scope) => ({ scope })),
  });
  assertEquals(result.results.map(({ scope }) => scope), scopes);
  assertEquals(page(result, 0).rows.map(keyOf), [
    "program:shared",
    "project:shared",
  ]);
  assertEquals(page(result, 1).rows.map(keyOf), ["task:t2", "task:t1"]);
  assertEquals(page(result, 2).rows.map(keyOf), [
    "session:first",
    "session:late",
  ]);
  assertEquals(page(result, 3).rows.map(keyOf), [
    "session:first",
    "session:middle",
    "session:late",
    "task:t1",
    "task:t2",
  ]);
  assertEquals(page(result, 4).rows.map(keyOf), ["task:t2", "task:t1"]);
  assertNotEquals(page(result, 1).validator, page(result, 4).validator);
  assertEquals(
    page(await f.check({ ...recent, n: 1 })).rows.map(keyOf),
    ["session:first", "task:t1"],
  );
  assertEquals(f.iteratorStarts, 1);

  const probes: HydrationCheckParams = {
    scopes: result.results.map(({ scope }, i) => ({
      scope,
      validator: page(result, i).validator,
    })),
  };
  f.reads = [];
  assertEquals(
    (await f.service.check(probes)).results,
    scopes.map((scope) => ({ kind: "unchanged", scope })),
  );
  assertEquals(f.reads, []);
  assertEquals(f.queue.size, 0);
});

Deno.test("Inbox tasks cursor is exact across tied keys, removal, reset and restart", async () => {
  const rows = [
    task("d", "x\u0000"),
    task("c", "x"),
    task("a", ""),
    task("b", "x"),
  ];
  const f = new Fixture(10, rows);
  await f.warm();
  const first = page(await f.check(tasksPage));
  assertEquals(first.rows.map(keyOf), ["task:a", "task:b"]);
  assert(first.nextCursor);
  const next = { ...tasksPage, cursor: first.nextCursor };
  const second = page(await f.check(next));
  assertEquals(second.rows.map(keyOf), ["task:c", "task:d"]);
  assertEquals(second.nextCursor, undefined);
  f.reads = [];
  assertEquals((await f.check(tasksPage, first.validator)).results, [
    { kind: "unchanged", scope: tasksPage },
  ]);
  assertEquals(f.reads, []);
  await assertRejects(
    () => f.check({ ...next, project: other }),
    HydrationParamsError,
  );
  await assertRejects(
    () => f.check({ ...tasksPage, cursor: "not a cursor" }),
    HydrationParamsError,
  );
  await assertRejects(
    () => f.check({ ...next, cursor: `${next.cursor}=` }),
    HydrationParamsError,
  );

  f.remove({ kind: "task", id: "b" });
  assertEquals((await f.check(next, second.validator)).results, [{
    kind: "unchanged",
    scope: next,
  }]);
  f.service.reset();
  await f.warm();
  assertEquals((await f.check(next, second.validator)).results, [{
    kind: "unchanged",
    scope: next,
  }]);

  const restarted = new Fixture(
    10,
    [...rows].reverse().map((row) => {
      assert(row.kind === "task");
      const { id, directory, name, order, sessions } = row.value.task;
      return {
        ...row,
        value: { task: { sessions, order, name, directory, id } },
      };
    }),
  );
  restarted.cut = {
    inbox: { generation: "two", revision: 100 },
    indexRevision: 21,
    summary: 0,
  };
  await restarted.warm();
  const reloaded = page(await restarted.check(tasksPage));
  assertEquals(reloaded.nextCursor, first.nextCursor);
  assertEquals(reloaded.validator, first.validator);
  assertEquals(
    reloaded.rows.map(({ hash }) => hash),
    first.rows.map(({ hash }) => hash),
  );
  assertNotEquals(reloaded.asOf, first.asOf);
});

Deno.test("Inbox hydration updates only keyed memberships and paces referenced task changes", async () => {
  const crossProject = { ...recent, project: "/cross-project", n: 1 };
  const f = new Fixture(2, [
    task("t1", "0"),
    task("t2", "0", other),
    session("s1", "1"),
    session("s2", "2"),
    session("s3", "3"),
    session("other", "1", "t2", otherRecent),
    session("cross-project", "1", "t1", crossProject),
  ]);
  await f.warm();
  const oneRecent = { ...recent, n: 1 };
  const oneOther = { ...otherRecent, n: 1 };
  const firstRead = f.check(oneRecent);
  assertEquals(f.queue.size, 0);
  const first = page(await firstRead);
  const cross = page(await f.check(crossProject));
  const untouched = page(await f.check(oneOther));
  const otherTasksPage = page(await f.check(otherTasks));

  f.reads = [];
  f.put(task("t1", "0", project, "new task value"));
  assertEquals(f.reads, ["task:t1"]);
  assertEquals(f.queue.size, 1);
  assertEquals((await f.check(oneRecent, first.validator)).results, [{
    kind: "unconfirmed",
    scope: oneRecent,
  }]);
  assertEquals((await f.check(crossProject, cross.validator)).results, [
    { kind: "unconfirmed", scope: crossProject },
  ]);
  assertEquals((await f.check(oneOther, untouched.validator)).results, [{
    kind: "unchanged",
    scope: oneOther,
  }]);
  assertEquals((await f.check(otherTasks, otherTasksPage.validator)).results, [{
    kind: "unchanged",
    scope: otherTasks,
  }]);
  f.step();
  assertEquals(f.queue.size, 1);
  assertEquals(
    (await f.check(oneRecent, first.validator)).results[0].kind,
    "unconfirmed",
  );
  f.drain();
  assertEquals(f.reads, ["task:t1"]);
  const refreshed = page(await f.check(oneRecent, first.validator));
  assertEquals(refreshed.rows[0].hash, first.rows[0].hash);
  assertNotEquals(refreshed.rows[1].hash, first.rows[1].hash);
  assertEquals(
    page(await f.check(crossProject, cross.validator)).rows[1].hash,
    refreshed.rows[1].hash,
  );

  f.reads = [];
  f.put(session("s1", "0", "t2", otherRecent));
  assertEquals(f.reads, ["session:s1"]);
  assertEquals(page(await f.check(oneRecent)).rows.map(keyOf), [
    "session:s2",
    "task:t1",
  ]);
  assertEquals(page(await f.check(oneOther)).rows.map(keyOf), [
    "session:s1",
    "task:t2",
  ]);
  f.remove({ kind: "task", id: "t1" });
  f.drain();
  assertEquals(page(await f.check(oneRecent)).rows.map(keyOf), ["session:s2"]);
});

Deno.test("Inbox hydration keeps partial distinct from empty/gone and fences cancelled rebuilds", async () => {
  const f = new Fixture(1, [task("t1", "0"), task("t2", "1")]);
  const empty = { kind: "projectTasks", project: "/empty" } as const;
  f.authorities.set(hydrationScopeKey(otherTasks), "gone");
  f.authorities.set(hydrationScopeKey(empty), "unconfirmed");
  assertEquals((await f.check(otherTasks)).results, [{
    kind: "gone",
    scope: otherTasks,
  }]);
  assertEquals((await f.check(empty)).results, [{
    kind: "unconfirmed",
    scope: empty,
  }]);
  assertEquals(f.queue.size, 0);
  assertEquals((await f.check(projectTasks)).results[0].kind, "unconfirmed");
  assertEquals(f.iteratorStarts, 0);
  assertEquals(f.reads, []);
  f.step();
  assertEquals(f.reads, ["task:t1"]);
  assertEquals((await f.check(projectTasks)).results[0].kind, "unconfirmed");
  f.put(task("t2", "1", project, "latest"));
  f.step();
  assertEquals(f.reads, ["task:t1", "task:t2", "task:t2"]);
  const stale = f.queue.values().next().value!;
  f.service.reset();
  assertEquals(f.iteratorCloses, 1);
  assertEquals(f.cancels, 1);
  assertEquals(f.queue.size, 0);
  const before = [...f.reads];
  stale();
  assertEquals(f.reads, before);
  await f.warm();
  assertEquals(f.iteratorStarts, 2);
  f.authorities.set(hydrationScopeKey(empty), "current");
  assertEquals(page(await f.check(empty)).rows, []);
});

Deno.test("Inbox hydration validates sliced captures against live changes and conservative cuts", async () => {
  const f = new Fixture(1, [task("t1", "1"), task("t2", "2"), task("t3", "3")]);
  await f.warm();
  const racing = f.check(projectTasks);
  assertEquals(f.reads, ["task:t1"]);
  f.put(task("t1", "1", project, "updated at the same timestamp"));
  f.step();
  assertEquals((await racing).results, [{
    kind: "unconfirmed",
    scope: projectTasks,
  }]);
  assertEquals(f.reads, ["task:t1", "task:t1"]);

  f.reads = [];
  const initialCut = structuredClone(f.cut);
  const stable = f.check(tasksPage);
  assertEquals(f.reads, ["task:t1"]);
  f.put(task("unrelated", "1", other));
  f.step();
  const stablePage = page(await stable);
  assertEquals(stablePage.rows.map(keyOf), ["task:t1", "task:t2"]);
  assertEquals(stablePage.asOf, initialCut);
  assert(stablePage.nextCursor);

  // A prior-page deletion moves this page's rank without changing its content.
  const after = { ...tasksPage, size: 1, cursor: stablePage.nextCursor };
  const batch = f.service.check({
    scopes: [{ scope: { ...tasksPage, size: 1 } }, { scope: after }],
  });
  f.remove({ kind: "task", id: "t1" });
  await Promise.resolve();
  f.step();
  const batchResult = await batch;
  assertEquals(batchResult.results[0].kind, "unconfirmed");
  assertEquals(page(batchResult, 1).rows.map(keyOf), ["task:t3"]);

  const displaced = f.check(projectTasks);
  f.cut.inbox.generation = "new owner";
  f.step();
  assertEquals((await displaced).results, [{
    kind: "unconfirmed",
    scope: projectTasks,
  }]);
});

Deno.test("Inbox hydration aborts pending and final-turn captures, and closes without more reads", async () => {
  const f = new Fixture(1, [task("t1", "1"), task("t2", "2")]);
  await f.warm();
  const controller = new AbortController();
  const request = f.check(projectTasks, undefined, controller.signal);
  assertEquals(f.queue.size, 1);
  controller.abort();
  await assertRejects(() => request, DOMException, "aborted");
  assertEquals(f.queue.size, 0);
  assertEquals(f.cancels, 1);
  assertEquals(f.reads, ["task:t1"]);

  const finalController = new AbortController();
  const final = f.check(projectTasks, undefined, finalController.signal);
  f.step();
  await Promise.resolve();
  assertEquals(f.reads.slice(-2), ["task:t1", "task:t2"]);
  finalController.abort();
  await assertRejects(() => final, DOMException, "aborted");

  const closing = f.check(projectTasks);
  assertEquals(f.queue.size, 1);
  f.service.close();
  assertEquals(f.queue.size, 0);
  assertEquals((await closing).results, [{
    kind: "unconfirmed",
    scope: projectTasks,
  }]);
  const before = [...f.reads];
  assertEquals((await f.check(projectTasks)).results[0].kind, "unconfirmed");
  assertEquals(f.reads, before);
});
