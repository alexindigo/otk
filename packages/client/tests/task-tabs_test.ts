// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import {
  createEntityStateStore,
  createTabs as canonicalTabs,
  presentedEntity,
  projectTabStrip,
  tabFace,
} from "@otk/client";
import {
  createTabs,
  fixtureEntries,
  inboxProjects,
  taskBreadcrumbs,
} from "./supervision-fixture.ts";
import {
  entityKey,
  type InboxSnapshot,
  type IndexEntry,
  taskEntityID,
  type TaskRecord,
} from "@otk/protocol";
import {
  readRememberedTaskSessions,
  writeRememberedTaskSessions,
} from "../tabs.ts";

Deno.test("tab faces expose the same title with an accessible count when supplied", () => {
  assertEquals(tabFace({ kind: "task", title: "Release" }), {
    title: "Release",
    count: undefined,
    label: "Release",
  });
  assertEquals(tabFace({ kind: "task", title: "" }), {
    title: "Task",
    count: undefined,
    label: "Session",
  });
  assertEquals(
    tabFace({ kind: "discovered", title: "Discovered", count: 12 }),
    {
      title: "Discovered",
      count: 12,
      label: "Discovered 12",
    },
  );
});

const entry = (id: string, timeUpdated = 1, parentID?: string): IndexEntry => ({
  id,
  title: id,
  parentID,
  directory: "/p",
  projectID: "p",
  timeCreated: 1,
  timeUpdated,
  archived: false,
  status: "idle",
  digest: { state: "digesting", revision: 0, turns: {} },
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});
const task = (id: string, sessions = [id], order = 0): TaskRecord => ({
  id,
  sessions,
  order,
  directory: "/p",
  name: id,
});
const inbox = (tasks: TaskRecord[] = []): InboxSnapshot => ({
  tasks,
  projects: [],
  seen: {},
  finishes: {},
  pathTemplates: [],
});
const model = () =>
  createTabs(() => {
    throw Error("No promotion");
  });

function rememberedStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

Deno.test("task last-selected session survives a fresh tabs owner after reload", () => {
  const storage = rememberedStorage();
  const input = {
    directory: "/p",
    entries: [entry("first"), entry("last")],
    inbox: inbox([task("task", ["first", "last"])]),
  };
  const sources = {
    input: () => input,
    session: (id: string) => Promise.resolve(entry(id)),
    opened: () => new Map([["first", {}], ["last", {}]]),
    rememberedStorage: { storage, key: "project" },
  };
  const before = createTabs(
    () => Promise.reject(Error("No promotion")),
    undefined,
    sources,
  );
  before.update(input);
  before.observeSelection("last");
  before.stop();
  const after = createTabs(
    () => Promise.reject(Error("No promotion")),
    undefined,
    sources,
  );
  try {
    after.update(input);
    assertEquals(after.rememberedFor("task"), "last");
    assertEquals(after.sessionFor("task"), "last");
    after.select({ kind: "task", id: "task" });
    assertEquals(after.state.sessionID, "last");
  } finally {
    after.stop();
  }
});

Deno.test("remembered task helpers round-trip validated bounded entries without Discovered", () => {
  const storage = rememberedStorage();
  const entries = new Map<string, { id: string; closeRevision?: number }>(
    Array.from({ length: 205 }, (_, index) =>
      [
        `task-${index}`,
        { id: `session-${index}`, closeRevision: index },
      ] as const),
  );
  entries.set("discovered", { id: "external", closeRevision: 0 });
  writeRememberedTaskSessions(storage, "project", entries);
  assertEquals(
    [...readRememberedTaskSessions(storage, "project")],
    [...entries].slice(5, -1),
  );
  assertEquals(readRememberedTaskSessions(storage, "other"), new Map());
  // Reading independently-written input has the same bound.
  storage.setItem("project", JSON.stringify([...entries]));
  assertEquals(readRememberedTaskSessions(storage, "project").size, 200);
  storage.setItem(
    "project",
    JSON.stringify([
      ["valid", { id: "session" }],
      ["discovered", { id: "external" }],
      ["", { id: "empty-task" }],
      ["empty-session", { id: "" }],
      ["bad-revision", { id: "session", closeRevision: "1" }],
      ["negative", { id: "session", closeRevision: -1 }],
      ["fractional", { id: "session", closeRevision: 1.5 }],
      ["null", null],
      ["array", []],
      ["extra", { id: "session" }, "ignored"],
      ["missing"],
      null,
      ["valid", { id: "latest", closeRevision: 2, extra: true }],
    ]),
  );
  assertEquals([...readRememberedTaskSessions(storage, "project")], [
    ["valid", { id: "latest", closeRevision: 2 }],
  ]);
});

Deno.test("remembered task helpers tolerate absent, blocked and corrupt storage", () => {
  const entries = new Map([["task", { id: "last" }]]);
  assertEquals(readRememberedTaskSessions(null, "project"), new Map());
  writeRememberedTaskSessions(null, "project", entries);
  const blocked = {
    ...rememberedStorage(),
    getItem() {
      throw new DOMException("Blocked", "SecurityError");
    },
    setItem() {
      throw new DOMException("Full", "QuotaExceededError");
    },
  };
  assertEquals(readRememberedTaskSessions(blocked, "project"), new Map());
  writeRememberedTaskSessions(blocked, "project", entries);
  const storage = rememberedStorage();
  for (const corrupt of ["{", "null", "{}", "42", '"string"']) {
    storage.setItem("project", corrupt);
    assertEquals(readRememberedTaskSessions(storage, "project"), new Map());
  }
});

Deno.test("tabs keep live selection usable without readable or writable remembered storage", () => {
  const corrupt = rememberedStorage();
  corrupt.setItem("project", "{");
  const blocked = {
    ...rememberedStorage(),
    getItem() {
      throw new DOMException("Blocked", "SecurityError");
    },
    setItem() {
      throw new DOMException("Full", "QuotaExceededError");
    },
  };
  for (const storage of [null, corrupt, blocked]) {
    const input = {
      directory: "/p",
      entries: [entry("first"), entry("last")],
      inbox: inbox([task("task", ["first", "last"])]),
    };
    const tabs = createTabs(
      () => Promise.reject(Error("No promotion")),
      undefined,
      {
        input: () => input,
        session: (id) => Promise.resolve(entry(id)),
        opened: () => new Map([["first", {}], ["last", {}]]),
        rememberedStorage: { storage, key: "project" },
      },
    );
    try {
      tabs.update(input);
      assertEquals(tabs.sessionFor("task"), "first");
      tabs.observeSelection("last");
      assertEquals(tabs.sessionFor("task"), "last");
    } finally {
      tabs.stop();
    }
  }
});

for (const invalid of ["closed", "deleted", "detached", "revision"] as const) {
  Deno.test(`reloaded task falls back when remembered member is ${invalid}`, () => {
    const storage = rememberedStorage();
    writeRememberedTaskSessions(
      storage,
      "project",
      new Map([
        ["task", { id: "last", closeRevision: 1 }],
      ]),
    );
    const record = {
      ...task(
        "task",
        invalid === "detached" ? ["first"] : ["first", "last", "reopen"],
      ),
      closeRevision: invalid === "revision" ? 2 : 1,
      reopenSession: invalid === "revision" ? "reopen" : undefined,
    };
    const input = {
      directory: "/p",
      entries: [
        entry("first"),
        {
          ...entry("last"),
          ...(invalid === "deleted" && {
            deleted: { at: 1, how: "provider" as const },
          }),
        },
        entry("reopen"),
      ],
      inbox: inbox([record]),
    };
    const tabs = createTabs(
      () => Promise.reject(Error("No promotion")),
      undefined,
      {
        input: () => input,
        session: (id) => Promise.resolve(entry(id)),
        opened: () =>
          new Map(
            (invalid === "closed"
              ? ["first", "reopen"]
              : ["first", "last", "reopen"])
              .map((id) => [id, {}]),
          ),
        rememberedStorage: { storage, key: "project" },
      },
    );
    try {
      tabs.update(input);
      const expected = invalid === "revision" ? "reopen" : "first";
      assertEquals(tabs.sessionFor("task"), expected);
      tabs.select({ kind: "task", id: "task" });
      assertEquals(tabs.state.sessionID, expected);
    } finally {
      tabs.stop();
    }
  });
}

Deno.test("closing a session or task clears its persisted remembered choice", () => {
  for (const closeTask of [false, true]) {
    const storage = rememberedStorage();
    const input = {
      directory: "/p",
      entries: [entry("first"), entry("last")],
      inbox: inbox([task("task", ["first", "last"])]),
    };
    const sources = {
      input: () => input,
      session: (id: string) => Promise.resolve(entry(id)),
      opened: () => new Map([["first", {}], ["last", {}]]),
      rememberedStorage: { storage, key: "project" },
    };
    const before = createTabs(
      () => Promise.reject(Error("No promotion")),
      undefined,
      sources,
    );
    before.update(input);
    before.observeSelection("last");
    if (closeTask) {
      input.inbox.tasks = [{
        ...input.inbox.tasks[0],
        closed: true,
        closeRevision: 1,
      }];
      before.update(input);
    } else before.close("last");
    assertEquals(readRememberedTaskSessions(storage, "project"), new Map());
    before.stop();
    const after = createTabs(
      () => Promise.reject(Error("No promotion")),
      undefined,
      sources,
    );
    try {
      after.update(input);
      assertEquals(after.rememberedFor("task"), undefined);
      assertEquals(after.sessionFor("task"), closeTask ? undefined : "first");
    } finally {
      after.stop();
    }
  }
});

Deno.test("live remembered choices retain the latest 200 task interactions", () => {
  const storage = rememberedStorage();
  const records = Array.from(
    { length: 201 },
    (_, index) => task(`task-${index}`, [`session-${index}`]),
  );
  const input = {
    directory: "/p",
    entries: records.map((record) => entry(record.sessions[0])),
    inbox: inbox(records),
  };
  const tabs = createTabs(
    () => Promise.reject(Error("No promotion")),
    undefined,
    {
      input: () => input,
      session: (id) => Promise.resolve(entry(id)),
      rememberedStorage: { storage, key: "project" },
    },
  );
  try {
    for (let index = 0; index < 200; index++) {
      tabs.observeSelection(`session-${index}`);
    }
    tabs.observeSelection("session-0");
    tabs.observeSelection("session-200");
    assertEquals(tabs.rememberedFor("task-1"), undefined);
    assertEquals(tabs.rememberedFor("task-0"), "session-0");
    assertEquals(readRememberedTaskSessions(storage, "project").size, 200);
    assertEquals(
      readRememberedTaskSessions(storage, "project").has("task-1"),
      false,
    );
  } finally {
    tabs.stop();
  }
});

Deno.test("the task preview contains only tasks while Discovered keeps its independent rollup", () => {
  const tabs = model();
  tabs.update({
    directory: "/p",
    entries: [entry("external")],
    inbox: inbox([task("existing", [])]),
  });
  const items = tabs.tabs();
  const discovered = items.find((item) => item.kind === "discovered");
  assert(discovered);
  const result = projectTabStrip(items, (rows) => {
    assertEquals(rows.map((row) => row.id), ["existing"]);
    return [{ ...rows[0], title: "Requested name", unsettled: true }, {
      ...rows[0],
      id: "pending",
      unsettled: true,
      placeholder: true,
    }];
  });
  assertEquals(result.tasks.map((row) => row.id), ["existing", "pending"]);
  assertEquals(result.tasks[0].title, "Requested name");
  assertEquals(result.tasks[1].placeholder, true);
  assertEquals(result.tabs, result.tasks);
  assertEquals(tabs.discovered(), discovered);
  assertEquals(projectTabStrip(result.tasks).tabs, result.tasks);
});

Deno.test("task readiness joins canonical project publication without weakening selection", async () => {
  const tabs = model(),
    input = { directory: "/p", entries: [], inbox: inbox() };
  tabs.update(input);
  let complete = false;
  const first = tabs.taskReady("late").then((ready) => {
    complete = true;
    return ready;
  });
  const second = tabs.taskReady("late");
  input.inbox.tasks.push({ ...task("late"), directory: "/other" });
  tabs.update(input);
  await Promise.resolve();
  assertEquals(complete, false);
  input.inbox.tasks.push(task("late", []));
  tabs.update(input);
  assertEquals(await first, true);
  assertEquals(await second, true);
  assertEquals(await tabs.taskReady("late"), true);
  tabs.select({ kind: "task", id: "late" });
  assertEquals(tabs.state.selected, { kind: "task", id: "late" });
});

Deno.test("task readiness settles on owner replacement and stop, never joins a replacement project", async () => {
  const tabs = model();
  tabs.update({ directory: "/p", entries: [], inbox: inbox() });
  const replaced = tabs.taskReady("late");
  tabs.update({
    directory: "/other",
    entries: [],
    inbox: inbox([{ ...task("late"), directory: "/other" }]),
  });
  assertEquals(await replaced, false);
  const stopped = tabs.taskReady("absent");
  tabs.stop();
  assertEquals(await stopped, false);
  assertEquals(await tabs.taskReady("late"), false);
});

Deno.test("task readiness cancellation releases one borrower without retiring shared publication", async () => {
  const tabs = model(), lifetime = new AbortController();
  const input = { directory: "/p", entries: [], inbox: inbox() };
  tabs.update(input);
  const retired = tabs.taskReady("late", lifetime.signal);
  const retained = tabs.taskReady("late");
  lifetime.abort();
  assertEquals(await retired, false);
  input.inbox.tasks.push(task("late", []));
  tabs.update(input);
  assertEquals(await retained, true);
  assertEquals(await tabs.taskReady("late", lifetime.signal), false);
  assertEquals(await tabs.taskReady("late"), true);
  tabs.select({ kind: "task", id: "late" });
  assertEquals(tabs.state.selected, { kind: "task", id: "late" });
});

Deno.test("authoritative detachment keeps a viewed tombstone without preview; Close retains membership", () => {
  const tabs = model(),
    deleted = {
      ...entry("session"),
      deleted: { at: 1, how: "provider" as const },
    };
  tabs.update({
    directory: "/p",
    entries: [deleted],
    inbox: inbox([task("task", [deleted.id])]),
  });
  tabs.observeSelection(deleted.id);
  assertEquals(tabs.rememberedFor("task"), deleted.id);
  tabs.update({
    directory: "/p",
    entries: [deleted],
    inbox: inbox([task("task", [])]),
  });
  assertEquals(tabs.state.sessionID, deleted.id);
  assertEquals(tabs.entry(deleted.id)?.deleted, deleted.deleted);
  assertEquals(tabs.state.selected, undefined);
  assertEquals(tabs.state.selected?.kind === "discovered", false);
  assertEquals(tabs.tabs().map((row) => row.id), ["task"]);
  assertEquals(tabs.tasks(), [task("task", [])]);

  const retained = task("task", [deleted.id]);
  tabs.update({
    directory: "/p",
    entries: [deleted],
    inbox: inbox([retained]),
  });
  assertEquals(tabs.rememberedFor("task"), deleted.id);
  const closed: TaskRecord = { ...retained, closed: true, closeRevision: 1 };
  tabs.update({ directory: "/p", entries: [deleted], inbox: inbox([closed]) });
  assertEquals(tabs.taskFor(deleted.id), closed);
  assertEquals(tabs.tabs(), []);
  assertEquals(tabs.rememberedFor("task"), undefined);
  tabs.stop();
});

Deno.test("tab and crumb reads share cached keyed inputs instead of borrowing the population again", () => {
  const entries = Array.from({ length: 300 }, (_, i) => entry(`session-${i}`));
  const meta = inbox([task("task", [entries[0].id])]);
  const reads = { entries: 0, inbox: 0, taskActivity: 0 };
  const tabs = canonicalTabs(() => Promise.reject(new Error("No promotion")));
  tabs.update({
    directory: "/p",
    get entries() {
      reads.entries++;
      return entries;
    },
    get inbox() {
      reads.inbox++;
      return meta;
    },
    get taskActivity() {
      reads.taskActivity++;
      return {};
    },
  });
  reads.entries = reads.inbox = reads.taskActivity = 0;
  assertEquals(tabs.tabs().map((tab) => tab.id), ["task"]);
  tabs.crumbs();
  tabs.tabs();
  tabs.entry(entries[0].id);
  assertEquals(reads, { entries: 0, inbox: 0, taskActivity: 0 });
});

Deno.test("D92 redraw: tab aggregate and irrelevant evidence do not walk or republish the selected trail", () => {
  const root = entry("root"), child = entry("child", 2, root.id);
  const saved = [task("saved", [root.id])];
  const meta = inbox(saved);
  const rows = fixtureEntries([root, child], saved);
  let parentReads = 0, hierarchyReads = 0;
  const measured = (row: IndexEntry): IndexEntry => ({
    ...row,
    get parentID() {
      parentReads++;
      return row.parentID;
    },
    get hierarchy() {
      hierarchyReads++;
      return row.hierarchy;
    },
  });
  const childKey = entityKey("session", child.id);
  const savedID = taskEntityID("task", "saved");
  const savedKey = entityKey("task", savedID);
  const checkoutID = taskEntityID("discovered", "/p/checkout");
  const checkoutKey = entityKey("task", checkoutID);
  const checkout = (roots: number) => ({
    ...presentedEntity("task", checkoutID, "working"),
    discovered: {
      roots,
      members: roots,
      roster: Array.from(
        { length: roots },
        (_, index) => ({
          ...entry(`discovered-${index}`),
          directory: "/p/checkout",
        }),
      ),
    },
  });
  const replica = meta.entities = {
    [checkoutKey]: checkout(1),
    [childKey]: presentedEntity("session", child.id, "none"),
  };
  const entities = createEntityStateStore({ read: () => replica });
  const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
  const input = {
    version: 1,
    directory: "/p",
    directories: ["/p", "/p/checkout"],
    entries: rows.map(measured),
    inbox: meta,
    entities,
  };
  try {
    tabs.update(input);
    tabs.observeSelection(child.id);
    const trail = tabs.trail(), strip = tabs.tabs();
    assertEquals(trail.path.map((crumb) => crumb.id), [root.id, child.id]);
    parentReads = hierarchyReads = 0;

    replica[checkoutKey] = checkout(2);
    entities.observe([checkoutKey], "live");
    const afterCount = tabs.trail(), nextStrip = tabs.tabs();
    assertEquals(tabs.discovered()?.count, 2);
    replica[childKey] = { ...replica[childKey], terminal: 5 };
    entities.observe([childKey], "live");
    const afterEvidence = tabs.trail();
    assertEquals({ parentReads, hierarchyReads }, {
      parentReads: 0,
      hierarchyReads: 0,
    });
    assertStrictEquals(afterCount, trail);
    assertStrictEquals(afterEvidence, trail);
    assertStrictEquals(tabs.tabs(), nextStrip);
    assertStrictEquals(nextStrip[0], strip[0]);
    assertStrictEquals(tabs.discovered(), nextStrip.at(-1));

    replica[childKey] = presentedEntity("session", child.id, "working");
    replica[savedKey] = presentedEntity("task", savedID, "blocked");
    entities.observe([childKey, savedKey], "live");
    assertEquals(tabs.crumbs().at(-1)?.status, "working");
    assertEquals(tabs.tabs()[0].status, "blocked");
    assertEquals({ parentReads, hierarchyReads }, {
      parentReads: 0,
      hierarchyReads: 0,
    });

    const lit = tabs.trail(), litStrip = tabs.tabs();
    tabs.update({
      ...input,
      version: 2,
      inbox: inbox([{ ...saved[0], sessions: [root.id] }]),
    });
    assertStrictEquals(tabs.tabs(), litStrip);
    const renamed = [{ ...saved[0], name: "Renamed task" }];
    tabs.update({ ...input, version: 3, inbox: inbox(renamed) });
    assertEquals(tabs.selectedTitle(), "Renamed task");
    assertEquals(tabs.tabs()[0].title, "Renamed task");
    assertStrictEquals(tabs.trail(), lit);
    const newTitle = { ...rows[1], title: "Renamed selected session" };
    tabs.update({
      ...input,
      version: 4,
      entries: [input.entries[0], newTitle],
      inbox: inbox(renamed),
    });
    assertEquals(tabs.entry(tabs.state.sessionID!)?.title, newTitle.title);
    assertStrictEquals(tabs.trail(), lit);

    const detached = fixtureEntries([root, child], []);
    tabs.update({
      ...input,
      version: 5,
      entries: detached,
      inbox: inbox(),
    });
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: child.id,
    });
    assertEquals(
      tabs.trail().task,
      entityKey("task", taskEntityID("session", root.id)),
    );
    assertEquals(tabs.crumbs().at(-1)?.status, "working");
    tabs.observeSelection(root.id);
    assertEquals(tabs.path().map((crumb) => crumb.id), [root.id]);
  } finally {
    tabs.stop();
    entities.stop();
  }
});

Deno.test("task tabs keep saved order through activity changes and accept explicit moves", () => {
  const entries = [
    entry("idle", 100),
    entry("working", 20),
    entry("done", 10),
    entry("blocked", 1),
    entry("newer", 200),
  ];
  entries[1].status = "busy";
  entries[3].attention.questions = 1;
  const meta = inbox(entries.map((e, i) => task(e.id, [e.id], i)));
  meta.finishes.done = 50;
  const tabs = model();
  const input = { directory: "/p", entries, inbox: meta };
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => t.id), [
    "idle",
    "working",
    "done",
    "blocked",
    "newer",
  ]);
  meta.tasks.reverse().forEach((t, i) => t.order = i);
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => t.id), [
    "newer",
    "blocked",
    "done",
    "working",
    "idle",
  ]);
  entries[4].status = "busy";
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => t.id), [
    "newer",
    "blocked",
    "done",
    "working",
    "idle",
  ]);
});

Deno.test("keyed task membership authorizes an exact session before list admission", () => {
  const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
  const saved = [task("task", ["a", "pending"])];
  const [a, pending] = fixtureEntries([entry("a"), entry("pending")], saved);
  const meta = inbox(saved);
  meta.entities = Object.fromEntries([a.id, pending.id].map((id) => [
    entityKey("session", id),
    { ...presentedEntity("session", id, "none"), opened: true as const },
  ]));
  const input = { directory: "/p", entries: [a], inbox: meta };
  tabs.update(input);
  tabs.select({ kind: "task", id: "task" });
  assertEquals(tabs.taskFor("pending"), undefined);
  assertEquals(tabs.state.sessionID, "a");
  assertEquals(tabs.sessionFor("task"), "a");
  tabs.update({ ...input, context: [a, pending] });
  assertEquals(tabs.taskFor("pending")?.id, "task");
  assertEquals(tabs.sessionFor("task"), "a");
  tabs.observeSelection("pending");
  assertEquals(tabs.state.selected, { kind: "task", id: "task" });
  assertEquals(tabs.state.sessionID, "pending");
  assertEquals(tabs.sessionFor("task"), "pending");
  tabs.stop();
});

Deno.test("task launcher without a proven root does not nominate a session", () => {
  const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
  const anchors = [
    entry("pending", 1, "absent"),
    entry("foreign"),
    entry("child", 1, "root"),
    entry("root"),
  ];
  const record = task("task", ["missing", "pending", "foreign", "root"]);
  const foreign = task("foreign-task", ["foreign"], 1);
  const [pending, foreignRoot, child] = fixtureEntries(anchors, [
    foreign,
    record,
  ]);
  const entries = [pending, foreignRoot, child];
  tabs.update({
    directory: "/p",
    entries,
    inbox: inbox([record, foreign, task("empty", [], 2)]),
  });
  assertEquals(tabs.tabs().map((tab) => [tab.id, tab.sessions]), [
    ["task", []],
    ["foreign-task", ["foreign"]],
    ["empty", []],
  ]);
  assertEquals(tabs.taskFor("child")?.id, "task");
  tabs.select({ kind: "task", id: "task" });
  assertEquals(tabs.state.selected, { kind: "task", id: "task" });
  assertEquals(tabs.state.sessionID, undefined);
  assertEquals(tabs.crumbs(), []);
  assertEquals(tabs.sessionFor("empty"), undefined);
  tabs.observeSelection("child");
  assertEquals(tabs.rememberedFor("task"), "child");
  assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["child"]);
  tabs.stop();
});

Deno.test("D78: a mixed task lamp shows an unseen finish without changing saved strip order", () => {
  const running = { ...entry("running"), status: "busy" as const },
    finished = entry("finished"),
    newer = { ...entry("newer", 100), status: "busy" as const };
  const meta = inbox([
    task("mixed", [running.id, finished.id]),
    task("newer", [newer.id]),
  ]);
  meta.finishes.finished = 50;
  const tabs = model();
  tabs.update({
    directory: "/p",
    entries: [running, finished, newer],
    inbox: meta,
  });
  assertEquals(tabs.tabs().map((tab) => [tab.id, tab.status]), [
    ["mixed", "finished"],
    ["newer", "working"],
  ]);
  tabs.stop();
});

Deno.test("pending operation lamp paint cannot change saved task order", () => {
  const finished = {
      ...entry("finished"),
      operationStatus: "working" as const,
    },
    newer = entry("newer", 100);
  const meta = inbox([
    task("finished", [finished.id]),
    task("newer", [newer.id]),
  ]);
  meta.supervision = {
    finished: { state: "finishedUnseen", terminal: 50 },
    newer: { state: "working", terminal: 0 },
  };
  // Received operations are part of the server's task state, never a browser
  // overlay on completion bookkeeping (D62).
  meta.entities = Object.fromEntries(["finished", "newer"].map((id) => [
    `task:task/${id}`,
    {
      kind: "task" as const,
      id: `task/${id}`,
      state: "working" as const,
      previous: "none" as const,
      counts: { working: 1, blocked: 0, finished: 0, unseen: 0 },
    },
  ]));
  const tabs = canonicalTabs(() => Promise.reject(new Error("No promotion")));
  tabs.update({ directory: "/p", entries: [finished, newer], inbox: meta });
  assertEquals(tabs.tabs().map((tab) => [tab.id, tab.status]), [
    ["finished", "working"],
    ["newer", "working"],
  ]);
  tabs.stop();
});

Deno.test("helpers roll up to their nearest task and finished helpers remain mandatory until acknowledged", () => {
  const root = entry("root"),
    other = entry("other", 20),
    child = entry("child", 50, "root"),
    nested = entry("nested", 100, "child");
  const meta = inbox([
    task("root-task", [root.id]),
    task("other-task", [other.id]),
  ]);
  const tabs = model(),
    input = {
      directory: "/p",
      entries: [root, other, child, nested],
      inbox: meta,
    };
  child.status = "busy";
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => [t.id, t.status]), [[
    "root-task",
    "working",
  ], ["other-task", "none"]]);
  nested.attention.permissions = 1;
  tabs.update(input);
  assertEquals(tabs.tabs()[0].status, "blocked");
  child.status = "idle";
  nested.attention.permissions = 0;
  meta.finishes.child = meta.finishes.nested = 200;
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => t.status), ["finished", "none"]);
  assertEquals(inboxProjects(input.entries, meta, 0)[0].unread, true);
  meta.seen.child = meta.seen.nested = 200;
  meta.tasks.push(task("child-task", ["child"]));
  nested.status = "busy";
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => [t.id, t.status]), [
    ["root-task", "working"],
    ["other-task", "none"],
  ]);
  assertEquals(
    taskBreadcrumbs(meta.tasks[0], input.entries, meta.tasks).map((c) => c.id),
    ["root"],
  );
});

Deno.test("ungrouped mandatory helpers keep their human task visible (2.67 supersedes independent helper phantoms)", () => {
  const root = entry("root"),
    child = entry("child", 2, "root"),
    other = entry("other");
  const meta = inbox(),
    tabs = model(),
    input = { directory: "/p", entries: [root, child, other], inbox: meta };
  child.attention.questions = 1;
  tabs.update(input);
  // 2.67: helper attention lives inside its human task, not a new task tab.
  assertEquals(tabs.tabs().map((t) => [t.id, t.status]), [[
    "discovered",
    "blocked",
  ]]);
  tabs.observeSelection(child.id);
  assertEquals(tabs.state.selected, { kind: "discovered", sessionID: "child" });
  assertEquals(tabs.state.sessionID, "child");
  assertEquals(tabs.tabs().map((t) => [t.id, t.status]), [[
    "discovered",
    "blocked",
  ]]);
  child.attention.questions = 0;
  meta.finishes.child = 10;
  tabs.update(input);
  assertEquals(tabs.tabs().map((t) => [t.id, t.status]), [[
    "discovered",
    "finished",
  ]]);
  tabs.observeSelection("other");
  assertEquals(tabs.tabs().map((t) => t.id), ["discovered"]);
  meta.seen.child = 10;
  tabs.update(input);
  assertEquals(tabs.discovered()?.status, "none");
  tabs.observeSelection("child");
  tabs.close("child");
  assertEquals(tabs.discovered()?.count, 2);
});

Deno.test("D66 phantom crumbs isolate the native root within a multi-root task", () => {
  const a = entry("a"),
    b = entry("b"),
    child = entry("child", 2, "b"),
    nested = entry("nested", 3, "child");
  nested.status = "busy";
  const members = task("task", ["a", "b"]), entries = [a, b, child, nested];
  assertEquals(taskBreadcrumbs(members, entries).map((c) => [c.id, c.depth]), [
    ["a", 0],
  ]);
  child.attention.questions = 1;
  assertEquals(taskBreadcrumbs(members, entries).map((c) => c.id), [
    "a",
  ]);
  const tabs = model();
  tabs.update({
    directory: "/p",
    entries,
    inbox: { ...inbox(), tasks: [members] },
  });
  tabs.observeSelection(b.id);
  assertEquals(tabs.crumbs().map((c) => [c.id, c.depth]), [
    ["b", 0],
  ]);
  assertEquals(tabs.trail().task, "task:task/task");
  tabs.stop();
  child.attention.questions = 0;
  nested.status = "idle";
  assertEquals(taskBreadcrumbs(members, entries).map((c) => c.id), ["a"]);
  members.sessions.push("child");
  assertEquals(taskBreadcrumbs(members, entries).map((c) => c.id), [
    "a",
  ]);
});

Deno.test("rename and pin share captured-name promotion without selecting a late result, and failed rename never promotes", async () => {
  const named: string[] = [], meta = inbox();
  const tabs = createTabs((session) => {
    named.push(session.title);
    return Promise.resolve(task("persisted", [session.id]));
  });
  tabs.update({
    directory: "/p",
    entries: [entry("root"), entry("other")],
    inbox: meta,
  });
  tabs.observeSelection("root");
  const held = Promise.withResolvers<number>();
  const renaming = tabs.rename("root", "Captured name", () => held.promise);
  const pinning = tabs.pin("root");
  tabs.observeSelection("other");
  held.resolve(42);
  assertEquals(await renaming, 42);
  await pinning;
  assertEquals(named, ["Captured name"]);
  assertEquals(tabs.state.sessionID, "other");
  tabs.stop();
  const failed = createTabs(() => {
    throw Error("Must not promote a failed rename");
  });
  failed.update({ directory: "/p", entries: [entry("root")], inbox: meta });
  failed.observeSelection("root");
  await assertRejects(
    () =>
      failed.rename(
        "root",
        "Rejected",
        () => Promise.reject(Error("Native refused")),
      ),
    Error,
    "Native refused",
  );
  assertEquals(failed.tabs().map((tab) => tab.kind), ["discovered"]);
  failed.stop();
});

Deno.test("direct helper navigation stays on its human group across metadata updates", () => {
  const root = entry("root"), child = entry("child", 2, root.id);
  child.attention.questions = 1;
  const tabs = model(),
    input = { directory: "/p", entries: [root, child], inbox: inbox() };
  try {
    tabs.update(input);
    tabs.observeSelection(child.id);
    // 2.67: activity cannot turn a helper into an independent task.
    for (let pass = 0; pass < 2; pass++) {
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: child.id,
      });
      assertEquals(tabs.state.sessionID, child.id);
      assert(tabs.discovered());
      child.title = "Updated title";
      tabs.update(input);
    }
  } finally {
    tabs.stop();
  }
});

for (const followParent of [true, false]) {
  Deno.test(`crumbs preserve quiet cross-checkout ancestry and member order followParent=${followParent}`, () => {
    const a = entry("a"),
      b = { ...entry("b", 2, a.id), directory: "/other" },
      c = entry("c", 3, b.id);
    c.status = "busy";
    const meta = inbox([task("task", followParent ? [a.id] : [a.id, c.id])]);
    const tabs = model();
    try {
      tabs.update({
        directory: "/p",
        entries: [a, c],
        context: [a, b, c],
        followParent,
        inbox: meta,
      });
      tabs.observeSelection(c.id);
      // D103: quiet, unopened ancestors retain their structural facts.
      assertEquals(tabs.crumbs().map((crumb) => crumb.id), [c.id]);
      assertEquals(
        tabs.path().find((crumb) => crumb.id === b.id)?.external,
        true,
      );
      assertEquals(tabs.path().map((crumb) => crumb.id), [a.id, b.id, c.id]);
      assertEquals(tabs.state.sessionID, c.id);
    } finally {
      tabs.stop();
    }
  });
}
