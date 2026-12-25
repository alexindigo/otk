// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  createInbox,
  createTabs,
  inboxProjects,
  inboxStatus,
  rollup,
} from "./supervision-fixture.ts";
import { age } from "../format.ts";
import {
  acceptsSelectedEntityEpoch,
  createInbox as createInboxReplica,
  unread,
  unseenSessionFinish,
} from "../inbox.ts";
import { DEFAULT_PREFS, entityKey, isPreference } from "@otk/protocol";
import { lamp, presentedEntity } from "../entity-state.ts";
import type {
  EntityState,
  InboxSnapshot,
  IndexEntry,
  TaskRecord,
} from "@otk/protocol";
function entry(id: string, status: IndexEntry["status"] = "idle"): IndexEntry {
  return {
    id,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status,
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}
function snapshot(): InboxSnapshot {
  return {
    projects: [{
      directory: "/p",
      added: true,
      inactive: false,
      lastVisit: 0,
    }],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
  };
}

Deno.test("selected entity epoch must match the current view exactly", () => {
  assertEquals(acceptsSelectedEntityEpoch(3, 3), true);
  assertEquals(acceptsSelectedEntityEpoch(2, 3), false);
  assertEquals(acceptsSelectedEntityEpoch(4, 3), false);
  assertEquals(acceptsSelectedEntityEpoch(3, undefined), false);
});

Deno.test("selected entity uses the view epoch while baselines use the directory epoch", () => {
  const inbox = createInboxReplica(
    { call: () => Promise.reject(new Error("No request")) },
    undefined,
    undefined,
    () => 2,
    undefined,
    undefined,
    () => 3,
  );
  const value: EntityState = {
    id: "selected",
    kind: "session",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const key = entityKey("session", value.id);
  const frame = {
    t: "inbox.selectedEntity",
    epoch: 3,
    generation: "fixture",
    entityRevision: 2,
    sessionID: value.id,
    value,
  } as const;
  try {
    inbox.receive(frame);
    assertEquals(inbox.entities.get(key), value);
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 2,
      generation: "fixture",
      revision: 0,
      entityRevision: 1,
      inbox: snapshot(),
    });
    assertEquals(inbox.state.ready, true);
    assertEquals(inbox.entities.get(key), value);
    inbox.receive({ ...frame, epoch: 2, entityRevision: 3, value: null });
    assertEquals(inbox.entities.get(key), value);
  } finally {
    inbox.stop();
  }
});

Deno.test("startup lamps paint before readiness and reconcile at the Inbox revision fence", () => {
  const inbox = createInboxReplica(
    { call: () => Promise.reject(new Error("No request")) },
    undefined,
    undefined,
    () => 2,
    undefined,
    undefined,
    () => 3,
  );
  const entities = Object.fromEntries(
    (["project", "program", "archive", "global", "checkout", "task"] as const)
      .map((kind) => [
        entityKey(kind, "fixture"),
        presentedEntity(kind, "fixture", "working"),
      ]),
  );
  const startup = {
    t: "inbox.lamps",
    epoch: 2,
    generation: "fixture",
    entityRevision: 2,
    entities,
  } as const;
  const baseline = {
    t: "inbox.snapshot",
    epoch: 2,
    generation: "fixture",
    revision: 0,
    entityRevision: 1,
    inbox: snapshot(),
  } as const;
  const origins: string[] = [];
  inbox.entities.subscribe(({ origin }) => origins.push(origin));
  const project = entityKey("project", "fixture");
  const idle = presentedEntity("project", "fixture", "none");
  try {
    inbox.receive({ ...startup, epoch: 1, generation: "old-directory" });
    assertEquals(lamp(inbox.entities, project), "none");
    inbox.receive(startup);
    inbox.receive({
      ...startup,
      generation: "foreign",
      entityRevision: 9,
      entities: { [project]: idle },
    });
    assertEquals(inbox.state.ready, false);
    for (const key of Object.keys(entities)) {
      assertEquals(lamp(inbox.entities, key), "working", key);
    }
    assertEquals(origins, Object.keys(entities).map(() => "historical"));

    inbox.receive(baseline);
    assertEquals(inbox.state.ready, true);
    assertEquals(inbox.state.inbox.entities, entities);
    inbox.receive({
      ...baseline,
      revision: 1,
      entityRevision: 3,
      inbox: { ...snapshot(), entities: { [project]: idle } },
    });
    inbox.receive(startup);
    assertEquals(lamp(inbox.entities, project), "none");
    assertEquals(lamp(inbox.entities, "task:fixture"), "none");
  } finally {
    inbox.stop();
  }
});

Deno.test("inbox distinguishes its initial unknown snapshot from accepted empty metadata", () => {
  const inbox = createInbox({
    call: () => Promise.reject(new Error("No request")),
  });
  assertEquals(Reflect.get(inbox.state, "ready"), false);
  inbox.receive({
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: { ...snapshot(), projects: [] },
  });
  assertEquals(Reflect.get(inbox.state, "ready"), true);
  assertEquals(inbox.state.inbox.tasks, []);
  assertEquals(inbox.state.inbox.projects, []);
});
Deno.test("deleted metadata cannot retain live family attention or phantom tabs", () => {
  const inbox = snapshot();
  const root = {
    ...entry("root", "busy"),
    deleted: { at: 2, how: "otk" as const },
  };
  const child = {
    ...entry("child", "retry"),
    parentID: root.id,
    deleted: { at: 2, how: "provider" as const },
  };
  root.attention.childPermissions = 1;
  child.attention.permissions = 1;
  child.attention.error = "Old native failure";
  inbox.finishes.root = 10;
  assertEquals(inboxStatus(root, inbox), "none");
  assertEquals(inboxStatus(child, inbox), "none");
  assertEquals(rollup([root, child], inbox), "none");
  const tabs = createTabs(() => {
    throw new Error("No promotion expected");
  });
  try {
    tabs.update({ directory: "/p", entries: [root, child], inbox });
    assertEquals(tabs.tabs(), []);
    assertEquals(inboxProjects([root, child], inbox, 0)[0].status, "none");
  } finally {
    tabs.stop();
  }
});
Deno.test("D78: inbox rollup prioritizes unseen finishes over work without treating idle startup as a finish", () => {
  const inbox = snapshot(),
    idle = entry("idle"),
    busy = entry("busy", "busy"),
    done = entry("done"),
    blocked = entry("blocked");
  inbox.finishes.done = 10;
  blocked.attention.questions = 1;
  assertEquals(rollup([idle], inbox), "none");
  assertEquals(rollup([idle, done], inbox), "finished");
  assertEquals(rollup([done, busy], inbox), "finished");
  assertEquals(rollup([blocked, done, busy], inbox), "blocked");
  assertEquals(inboxStatus(entry("retry", "retry"), inbox), "working");
  blocked.attention.questions = 0;
  blocked.attention.error = "failed";
  assertEquals(inboxStatus(blocked, inbox), "blocked");
  assertEquals(rollup([], inbox), "none");
});
Deno.test("D78: tracked and discovered projects and task tabs share attention-first aggregation independently of input order", () => {
  const inbox = snapshot(),
    done = entry("done"),
    busy = entry("busy", "busy"),
    blocked = entry("blocked");
  inbox.finishes.done = 10;
  inbox.tasks.push({
    id: "task",
    directory: "/p",
    name: "Review",
    order: 0,
    sessions: ["done", "busy", "blocked"],
  });
  const tabs = createTabs(() => {
    throw new Error("unused");
  });
  for (const needsInput of [false, true]) {
    blocked.attention.permissions = needsInput ? 1 : 0;
    const expected = needsInput ? "blocked" : "finished";
    for (const entries of [[done, busy, blocked], [blocked, busy, done]]) {
      for (const projects of [inbox.projects, []]) {
        assertEquals(
          inboxProjects(entries, { ...inbox, projects }, 0)[0].status,
          expected,
        );
      }
      tabs.update({ directory: "/p", entries, inbox });
      assertEquals(tabs.tabs()[0].status, expected);
    }
  }
  inbox.seen.done = 10;
  blocked.attention.permissions = 0;
  tabs.update({ directory: "/p", entries: [done, busy, blocked], inbox });
  assertEquals(tabs.tabs()[0].status, "working");
  tabs.stop();
});
Deno.test("live-session unread borrows the entity replica independently of work and legacy marks", () => {
  const inbox = snapshot();
  const session = entry("s");
  const park = (unseen: boolean) =>
    inbox.entities = {
      "session:s": {
        kind: "session",
        id: "s",
        state: "working",
        previous: "none",
        counts: { blocked: 0, working: 1, finished: 0, unseen: Number(unseen) },
      },
    };
  assertEquals(unread(session, inbox), false);
  inbox.finishes.s = 10;
  assertEquals(unread(session, inbox), false);
  park(true);
  assert(unread(session, inbox));
  inbox.seen.s = 10;
  assert(unread(session, inbox));
  park(false);
  assertEquals(unread(session, inbox), false);
  inbox.finishes.s = 11;
  assertEquals(unread(session, inbox), false);
  park(true);
  assert(unread(session, inbox));
  assertEquals(
    unread({ ...session, deleted: { at: 12, how: "provider" } }, inbox),
    false,
  );
  assertEquals(inboxStatus(entry("s", "busy"), inbox), "working");
});
// S4 (decision 62): names are not tinted by visit age; the neutral clock and
// the stored ageing preference remain.
Deno.test("visit labels use the injected clock and the stored ageing preference stays valid", () => {
  const h = 3_600_000, last = 1000;
  for (
    const [elapsed, text] of [
      [0, "now"],
      [59_999, "now"],
      [12 * 60_000, "12m"],
      [2 * h, "2h"],
      [27 * h, "1d 3h"],
      [48 * h, "2d"],
    ] as const
  ) assertEquals(age(last, last + elapsed).text, text);
  assertEquals(age(last, 0).text, "now");
  assertEquals(DEFAULT_PREFS.projectAgeing, [2 * h, 8 * h, 24 * h]);
  assert(isPreference("projectAgeing", [10, 20, 30]));
  for (
    const invalid of [[10, 5, 30], [10, 10, 30], [0, 20, 30], [10, 20], [
      10,
      20,
      Infinity,
    ]]
  ) assertEquals(isPreference("projectAgeing", invalid), false);
});
Deno.test("project projections keep stored order, freeze inactive visits and expose every activity including new unread completion", () => {
  const inbox = snapshot();
  inbox.projects[0] = {
    ...inbox.projects[0],
    inactive: true,
    inactiveAt: 60_000,
  };
  inbox.projects.unshift({
    directory: "/q",
    added: false,
    inactive: false,
    lastVisit: 0,
  });
  const idle = entry("s");
  // Empty non-template directories retain policy metadata but no longer qualify as rows.
  const rows = inboxProjects([idle], inbox, 120_000);
  assertEquals(rows.map((p) => p.directory), ["/p"]);
  assertEquals(rows[0].timer?.time.text, "1m");
  assert(
    !("visitText" in rows[0]),
    "Project rows only expose structured visits",
  );
  for (
    const active of [entry("s", "busy"), {
      ...entry("s"),
      attention: { ...idle.attention, permissions: 1 },
    }]
  ) assertEquals(inboxProjects([active], inbox, 120_000)[0].inactive, false);
  inbox.finishes.s = 10;
  assertEquals(inboxProjects([idle], inbox, 120_000)[0].inactive, false);
  assertEquals(inboxProjects([idle], inbox, 120_000)[0].unread, true);
  inbox.seen.s = 10;
  assertEquals(inboxProjects([idle], inbox, 120_000)[0].inactive, true);
});
Deno.test("opening a project or session and all action wrappers reset the same server visit clock", async () => {
  let now = 1, visit = 0, seen = 0;
  const calls: string[] = [];
  const model = createInbox({
    call(method, _params) {
      calls.push(method);
      if (method === "projects.visit") visit = now;
      if (method === "sessions.seen") seen = now;
      return Promise.resolve(undefined) as never;
    },
  });
  await model.openProject("/p");
  assertEquals(visit, 1);
  now = 2;
  model.receive({
    t: "inbox.snapshot",
    generation: "g",
    revision: 0,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:s": {
          kind: "session",
          id: "s",
          state: "finished",
          previous: "working",
          terminal: 2,
          counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
        },
      },
    },
  });
  await model.openSession("s", "/p");
  assertEquals([visit, seen], [2, 2]);
  for (const action of ["send", "approve", "answer", "interrupt"]) {
    now++;
    assertEquals(await model.act("/p", () => Promise.resolve(action)), action);
    assertEquals(visit, now);
  }
  assertEquals(calls.filter((c) => c === "projects.visit").length, 6);
});
Deno.test("Discovered rolls up all four unassigned roots across reload", () => {
  const inbox = snapshot(), blocked = entry("blocked");
  blocked.attention.questions = 1;
  inbox.finishes.finished = 10;
  const entries = [
    entry("busy", "busy"),
    blocked,
    entry("finished"),
    entry("idle"),
    entry("grouped", "busy"),
  ];
  inbox.tasks.push({
    id: "task",
    directory: "/p",
    name: "exec",
    order: 0,
    sessions: ["grouped"],
  });
  for (let reload = 0; reload < 2; reload++) {
    const tabs = createTabs(() => {
      throw new Error("unused");
    });
    tabs.update({ directory: "/p", entries, inbox });
    assertEquals(tabs.tabs().map((t) => t.id), [
      "task",
      "discovered",
    ]);
    assertEquals(tabs.discovered()?.count, 4);
    assertEquals(tabs.discovered()?.status, "blocked");
  }
});
Deno.test("discovered selection changes its member, not the strip or activity lamp", () => {
  const inbox = snapshot(),
    tabs = createTabs(() => {
      throw new Error("unused");
    });
  inbox.tasks.push({
    id: "task",
    directory: "/p",
    name: "exec",
    order: 0,
    sessions: ["grouped"],
  });
  tabs.update({
    directory: "/p",
    entries: [entry("a"), entry("b"), entry("busy", "busy"), entry("grouped")],
    inbox,
  });
  tabs.observeSelection("a");
  tabs.observeSelection("b");
  assertEquals(tabs.tabs().map((t) => t.id), ["task", "discovered"]);
  tabs.observeSelection("busy");
  tabs.observeSelection("a");
  assertEquals(
    tabs.tabs().filter((t) => t.kind === "discovered").map((t) => t.id),
    ["discovered"],
  );
  assertEquals(tabs.discovered()?.status, "working");
  tabs.observeSelection("grouped");
  assertEquals(tabs.state.selected, { kind: "task", id: "task" });
  assertEquals(tabs.tabs().map((t) => t.id), ["task", "discovered"]);
});
Deno.test("phantom rule 3: pin, double-click and sending promote to a title-named task through an injected port", async () => {
  for (const action of ["pin", "double-click", "send"]) {
    const inbox = snapshot(), s = entry("session title");
    let promoted = 0;
    const tabs = createTabs((session) => {
      const task: TaskRecord = {
        id: "solid",
        directory: session.directory,
        name: session.title,
        order: 0,
        sessions: [session.id],
      };
      inbox.tasks.push(task);
      promoted++;
      return Promise.resolve(task);
    });
    const input = { directory: "/p", entries: [s], inbox };
    tabs.update(input);
    tabs.observeSelection(s.id);
    if (action === "send") await tabs.ensureTask(s.id);
    else await tabs.pin(s.id);
    tabs.update(input);
    assertEquals(tabs.tabs().map((t) => [t.kind, t.title, t.sessions]), [[
      "task",
      s.title,
      [s.id],
    ]]);
    assertEquals(tabs.state.selected, { kind: "task", id: "solid" });
    assertEquals(promoted, 1);
  }
});
Deno.test("Discovered keeps quiet roots as work and seen facts change", () => {
  const inbox = snapshot(),
    s = entry("s", "busy"),
    other = entry("other", "busy");
  const tabs = createTabs(() => {
    throw new Error("unused");
  });
  const input = { directory: "/p", entries: [s, other], inbox };
  tabs.update(input);
  tabs.select({ kind: "discovered", sessionID: "s" });
  s.status = "idle";
  inbox.finishes.s = 10;
  tabs.update(input);
  tabs.select({ kind: "discovered", sessionID: "other" });
  assertEquals(tabs.discovered()?.count, 2);
  tabs.select({ kind: "discovered", sessionID: "s" });
  inbox.seen.s = 10;
  tabs.update(input);
  assertEquals(tabs.discovered()?.count, 2);
  tabs.select({ kind: "discovered", sessionID: "other" });
  assertEquals(tabs.discovered()?.count, 2);
  assertEquals(input.entries.length, 2);
});

Deno.test("concurrent phantom promotions share one operation and a late result cannot steal a newer selection", async () => {
  const inbox = snapshot();
  let resolve!: (task: TaskRecord) => void, calls = 0;
  const tabs = createTabs(() => {
    calls++;
    return new Promise<TaskRecord>((done) => resolve = done);
  });
  tabs.update({
    directory: "/p",
    entries: [entry("a", "busy"), entry("b", "busy")],
    inbox,
  });
  tabs.observeSelection("a");
  const first = tabs.pin("a"), second = tabs.pin("a");
  await Promise.resolve();
  tabs.observeSelection("b");
  resolve({ id: "new", directory: "/p", name: "a", order: 0, sessions: ["a"] });
  await Promise.all([first, second]);
  assertEquals(calls, 1);
  assertEquals(tabs.state.selected, { kind: "discovered", sessionID: "b" });
});

Deno.test("task selection remembers its session and publishes input invalidation for reactive consumers", () => {
  const inbox = snapshot(),
    tabs = createTabs(() => {
      throw new Error("unused");
    });
  inbox.tasks.push({
    id: "task",
    directory: "/p",
    name: "exec",
    order: 0,
    sessions: ["a", "b"],
  });
  // D103: "I need to be able to close them, and open them."
  inbox.entities = Object.fromEntries(["a", "b"].map((id) => [
    entityKey("session", id),
    { ...presentedEntity("session", id, "none"), opened: true as const },
  ]));
  const input = {
    directory: "/p",
    entries: [entry("a"), entry("b"), entry("busy", "busy")],
    inbox,
  };
  tabs.update(input);
  const revision = tabs.state.revision;
  tabs.observeSelection("b");
  tabs.observeSelection("busy");
  tabs.select({ kind: "task", id: "task" });
  assertEquals(tabs.state.sessionID, "b");
  input.entries[2].status = "idle";
  tabs.update(input);
  assert(tabs.state.revision > revision);
  assertEquals(tabs.tabs().map((t) => t.id), ["task", "discovered"]);
});

Deno.test("helper URLs retain their exact view after detachment without manufacturing Open", () => {
  const inbox = snapshot(),
    tabs = createTabs(() => {
      throw new Error("unused");
    });
  const task = {
    id: "task",
    directory: "/p",
    name: "exec",
    order: 0,
    sessions: ["a"],
  };
  inbox.tasks.push(task);
  const input = {
    directory: "/p",
    entries: [entry("a"), { ...entry("helper"), parentID: "a" }],
    inbox,
  };
  tabs.update(input);
  tabs.observeSelection("helper");
  assertEquals(tabs.state.selected, { kind: "task", id: "task" });
  assertEquals(tabs.rememberedFor("task"), "helper");
  // D103: "I need to be able to close them, and open them." A URL only views.
  assertEquals(tabs.sessionFor("task"), undefined);
  task.sessions = [];
  tabs.update(input);
  assertEquals(tabs.state.sessionID, "helper");
  assertEquals(tabs.state.selected, {
    kind: "discovered",
    sessionID: "helper",
  });
  assertEquals(tabs.taskFor("helper"), undefined);
  assertEquals(tabs.tabs().map((tab) => tab.id), ["task", "discovered"]);
  tabs.observeSelection("helper");
  assertEquals(tabs.state.selected, {
    kind: "discovered",
    sessionID: "helper",
  });
  assertEquals(tabs.state.sessionID, "helper");
  task.sessions = ["a"];
  inbox.tasks.push({
    id: "helper-task",
    directory: "/p",
    name: "Helper",
    order: 1,
    sessions: ["helper"],
  });
  tabs.update(input);
  tabs.observeSelection("helper");
  assertEquals(tabs.state.selected, { kind: "task", id: "task" });
});

Deno.test("selected helpers reconcile task ownership and remembered identity when task or ancestry metadata arrives late", () => {
  for (const late of ["tasks", "ancestry"]) {
    const inbox = snapshot(),
      tabs = createTabs(() => {
        throw new Error("No promotion");
      });
    const root = entry("root"),
      helper = {
        ...entry("helper"),
        parentID: "root",
      };
    const nested = { ...entry("nested"), parentID: "helper" };
    const task = {
      id: "root-task",
      directory: "/p",
      name: "Root",
      order: 0,
      sessions: ["root"],
    };
    if (late === "ancestry") inbox.tasks.push(task);
    const input = {
      directory: "/p",
      entries: late === "ancestry" ? [helper, nested] : [root, helper, nested],
      inbox,
    };
    tabs.update(input);
    tabs.observeSelection("nested");
    assertEquals(tabs.state.sessionID, "nested");
    assertEquals(
      tabs.state.selected,
      late === "ancestry" ? undefined : {
        kind: "discovered",
        sessionID: "nested",
      },
    );
    assertEquals(
      tabs.state.selected?.kind === "discovered",
      late !== "ancestry",
    );
    if (late === "ancestry") {
      assertEquals(tabs.entry("nested")?.hierarchy?.membership, {
        kind: "pending",
      });
    }
    if (late === "tasks") inbox.tasks.push(task);
    else input.entries = [root, helper, nested];
    tabs.update(input);
    assertEquals(tabs.state.selected, { kind: "task", id: "root-task" });
    assertEquals(tabs.state.sessionID, "nested");
    assertEquals(tabs.rememberedFor("root-task"), "nested");
    // D103: "I need to be able to close them, and open them." No Open here.
    assertEquals(tabs.sessionFor("root-task"), undefined);
    assertEquals(tabs.state.selected?.kind === "discovered", false);
    inbox.tasks.push({
      ...task,
      id: "helper-task",
      sessions: ["helper"],
      order: 1,
    });
    tabs.update(input);
    assertEquals(tabs.state.selected, { kind: "task", id: "root-task" });
    assertEquals(tabs.sessionFor("helper-task"), undefined);
    inbox.tasks = [task];
    input.entries = [root, { ...helper, parentID: undefined }, nested];
    tabs.update(input);
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: "nested",
    });
    assertEquals(tabs.state.sessionID, "nested");
    tabs.observeSelection("nested");
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: "nested",
    });
    assertEquals(tabs.state.sessionID, "nested");
    tabs.stop();
  }
});

Deno.test("2.314 openSession delivers sessions.seen even when projects.visit rejects", async () => {
  const calls: Array<[string, unknown]> = [];
  const reported: unknown[] = [];
  const model = createInbox(
    {
      call(method, params) {
        calls.push([method, params]);
        if (method === "projects.visit") {
          return Promise.reject(new Error("visit failed")) as never;
        }
        return Promise.resolve(42) as never;
      },
    },
    undefined,
    (error) => reported.push(error),
  );
  model.receive({
    t: "inbox.snapshot",
    generation: "g",
    revision: 0,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:s": {
          kind: "session",
          id: "s",
          state: "finished",
          previous: "working",
          terminal: 42,
          counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
        },
      },
    },
  });
  await model.openSession("s", "/p", 42);
  assertEquals(calls, [
    ["projects.visit", { directory: "/p" }],
    ["sessions.seen", { sessionID: "s", terminal: 42 }],
  ]);
  assertEquals(reported.length, 1);
  model.stop();
});

Deno.test("2.314 unseenSessionFinish selects only sessions with authoritative counts.unseen > 0 and positive terminal", () => {
  const map = new Map<string, EntityState>([
    ["session:seen", {
      id: "seen",
      kind: "session",
      state: "none",
      previous: "finished",
      terminal: 100,
      counts: { working: 0, blocked: 0, finished: 0, unseen: 0 },
      evidence: {
        work: false,
        permissions: 0,
        questions: 0,
        descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
      },
    }],
    ["session:unseen-root", {
      id: "unseen-root",
      kind: "session",
      state: "finished",
      previous: "working",
      terminal: 200,
      counts: { working: 0, blocked: 0, finished: 1, unseen: 1 },
      evidence: {
        work: false,
        permissions: 0,
        questions: 0,
        descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
      },
    }],
    ["session:unseen-child", {
      id: "unseen-child",
      kind: "session",
      state: "finished",
      previous: "working",
      terminal: 300,
      runID: "run-300",
      counts: { working: 0, blocked: 0, finished: 1, unseen: 1 },
      evidence: {
        work: false,
        permissions: 0,
        questions: 0,
        descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
      },
    }],
  ]);
  const store = { get: (key: string) => map.get(key) };
  assertEquals(unseenSessionFinish(store, "missing"), undefined);
  assertEquals(unseenSessionFinish(store, "seen"), undefined);
  assertEquals(unseenSessionFinish(store, "unseen-root"), {
    sessionID: "unseen-root",
    terminal: 200,
  });
  assertEquals(unseenSessionFinish(store, "unseen-child"), {
    sessionID: "unseen-child",
    terminal: 300,
    runID: "run-300",
  });
});
