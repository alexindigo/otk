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
  acceptEntityKeyRevision,
  acceptEntityStreamRevision,
  acceptsSelectionEpoch,
  applySelectionToEntity,
  canMergeProjectOpenedMarks,
  canRecordOpenedInScope,
  createInbox as createInboxReplica,
  deleteCanonicalTaskAnswer,
  evaluateInboxBaseline,
  resolveInboxBaselineTaskScope,
  setCanonicalTaskAnswer,
  unread,
  unseenSessionFinish,
} from "../inbox.ts";
import { DEFAULT_PREFS, entityKey, isPreference } from "@otk/protocol";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { lamp, presentedEntity } from "../entity-state.ts";
import type {
  EntityState,
  InboxSnapshot,
  IndexEntry,
  ProjectSummary,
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

Deno.test("selection epoch matches current view exactly or falls back monotonically", () => {
  assertEquals(acceptsSelectionEpoch(3, 3, 2), true);
  assertEquals(acceptsSelectionEpoch(2, 3, 2), false);
  assertEquals(acceptsSelectionEpoch(4, 3, 2), false);
  assertEquals(acceptsSelectionEpoch(3, undefined, 2), true);
  assertEquals(acceptsSelectionEpoch(2, undefined, 2), true);
  assertEquals(acceptsSelectionEpoch(1, undefined, 2), false);
});

Deno.test("inbox.entities selection uses the view epoch while baselines use the directory epoch", () => {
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
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 2,
    entities: { [key]: value },
    selection: { epoch: 3, sessionID: value.id, composerLink: "running" },
  } as const;
  try {
    inbox.receive(frame);
    assertEquals(inbox.entities.get(key), {
      ...value,
      composerLink: "running",
    });
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 2,
      generation: "fixture",
      revision: 0,
      entityRevision: 1,
      inbox: snapshot(),
    });
    assertEquals(inbox.state.ready, true);
    assertEquals(inbox.entities.get(key), {
      ...value,
      composerLink: "running",
    });
    // Stale selection epoch cannot overwrite active selection metadata,
    // while connection-wide entity state still applies.
    inbox.receive({
      t: "inbox.entities",
      generation: "fixture",
      entityRevision: 3,
      selection: { epoch: 2, sessionID: null },
    });
    assertEquals(inbox.entities.get(key), {
      ...value,
      composerLink: "running",
    });
  } finally {
    inbox.stop();
  }
});

Deno.test("startup inbox.entities baseline paints before readiness and reconciles at the entityRevision fence", () => {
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
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 2,
    baseline: true,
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
    // Older in-flight WS inbox.entities baseline (rev 2) cannot regress rev 3!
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
Deno.test("project projections keep stored order, use stateSince for inactive rows and expose every activity including new unread completion", () => {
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
  const rows = inboxProjects([idle], {
    ...inbox,
    entities: {
      [entityKey("project", "/p")]: {
        kind: "project",
        id: "/p",
        state: "none",
        previous: "none",
        counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
        stateSince: 60_000,
      },
    },
  }, 120_000);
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

Deno.test("2.468a: evaluateInboxBaseline unifies baseline and recovery acceptance while preserving fresher summaries", () => {
  // Generation mismatch rejected when currentGeneration is pinned.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g2",
      incomingRevision: 0,
      incomingSummaryRevision: 0,
    }),
    { accept: false },
  );
  // Older patch revision rejected.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g1",
      incomingRevision: 4,
      incomingSummaryRevision: 12,
    }),
    { accept: false },
  );
  // Pending observed patch gap rejects baseline behind observed revision.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g1",
      incomingRevision: 6,
      incomingSummaryRevision: 10,
      observed: { generation: "g1", revision: 7 },
    }),
    { accept: false },
  );
  // Pending observedSummary gap rejects baseline behind observedSummary revision.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g1",
      incomingRevision: 7,
      incomingSummaryRevision: 11,
      observedSummary: { generation: "g1", revision: 12 },
    }),
    { accept: false },
  );
  // Newer patch revision with older summaryRevision and no summary gap accepts
  // the baseline while preserving already-applied summaries.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g1",
      incomingRevision: 6,
      incomingSummaryRevision: 8,
    }),
    { accept: true, applySummaries: false },
  );
  // Equal or newer summaryRevision applies summaries.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: "g1",
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g1",
      incomingRevision: 6,
      incomingSummaryRevision: 10,
    }),
    { accept: true, applySummaries: true },
  );
  // New generation (currentGeneration undefined during recover) applies summaries.
  assertEquals(
    evaluateInboxBaseline({
      currentGeneration: undefined,
      currentRevision: 5,
      currentSummaryRevision: 10,
      incomingGeneration: "g2",
      incomingRevision: 0,
      incomingSummaryRevision: 1,
    }),
    { accept: true, applySummaries: true },
  );
});

Deno.test("2.468a: baseline and recover preserve fresher summaries and clear observedSummary symmetrically", async () => {
  const summaryNew: ProjectSummary = {
    directory: "/p",
    status: "working",
    sessionCount: 7,
    unseenCount: 1,
    lastActivity: 700,
    authority: "current",
  };
  const summaryOld: ProjectSummary = {
    directory: "/p",
    status: "none",
    sessionCount: 1,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
  };
  const abortOf = (opt: unknown): AbortSignal | undefined =>
    opt instanceof AbortSignal
      ? opt
      : (opt as { signal?: AbortSignal } | undefined)?.signal;
  let inboxGetCalls = 0;
  let releaseSecondGet!: (value: unknown) => void;
  const secondGetGate = new Promise((resolve) => {
    releaseSecondGet = resolve;
  });
  let aborted = false;
  const inbox = createInboxReplica({
    call(method, _params, opt) {
      assertEquals(method, "inbox.get");
      inboxGetCalls++;
      if (inboxGetCalls === 1) {
        // Return stale revision 3 (behind observed 4) first, then release
        // revision 4 with older summaryRevision (1 < 2).
        return Promise.resolve({
          generation: "g1",
          revision: 3,
          summaryRevision: 1,
          inbox: {
            ...snapshot(),
            seen: { s1: 33 },
            summaries: { "/p": summaryOld },
          },
        }) as never;
      }
      abortOf(opt)?.addEventListener("abort", () => {
        aborted = true;
      });
      return secondGetGate as never;
    },
  });
  try {
    // 1. Initial baseline at revision 1, summaryRevision 1.
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 1,
      summaryRevision: 1,
      inbox: {
        ...snapshot(),
        summaries: { "/p": summaryOld },
      },
    });
    // 2. Advance summaryRevision to 2 via inbox.summaries.
    inbox.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 1,
      revision: 2,
      summaries: [summaryNew],
    });
    assertEquals(inbox.state.inbox.summaries?.["/p"], summaryNew);

    // 3. baseline() with newer revision 2 but older summaryRevision 1 must
    // accept the newer patch state while preserving summaryNew.
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 2,
      summaryRevision: 1,
      inbox: {
        ...snapshot(),
        seen: { s0: 22 },
        summaries: { "/p": summaryOld },
      },
    });
    assertEquals(inbox.state.inbox.seen.s0, 22);
    assertEquals(inbox.state.inbox.summaries?.["/p"], summaryNew);

    // 4. Patch gap to revision 4 triggers recover(); first inbox.get returns
    // stale revision 3 (rejected), second returns revision 4 with older
    // summaryRevision 1 (< 2) which must be accepted while preserving summaryNew.
    inbox.receive({
      t: "inbox.patch",
      generation: "g1",
      from: 3,
      revision: 4,
      ops: [{ op: "seen", sessionID: "s1", time: 33 }],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseSecondGet({
      generation: "g1",
      revision: 4,
      summaryRevision: 1,
      inbox: {
        ...snapshot(),
        seen: { s1: 33 },
        summaries: { "/p": summaryOld },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(inbox.state.inbox.seen.s1, 33);
    assertEquals(inbox.state.inbox.summaries?.["/p"], summaryNew);
    assertEquals(aborted, false);
  } finally {
    inbox.stop();
  }

  // 5. Dedicated recover() test: 1 call (no spin) + symmetric observedSummary cleanup.
  let calls = 0;
  let abortedBySummaries = false;
  let abortedBySnapshot = false;
  const inbox2 = createInboxReplica({
    call(_method, _params, opt) {
      calls++;
      if (calls === 1) {
        return Promise.resolve({
          generation: "g1",
          revision: 5,
          summaryRevision: 1,
          inbox: {
            ...snapshot(),
            seen: { s5: 55 },
            summaries: { "/p": summaryOld },
          },
        }) as never;
      }
      if (calls === 2) {
        return new Promise((_resolve, reject) => {
          abortOf(opt)?.addEventListener("abort", () => {
            abortedBySummaries = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }) as never;
      }
      return new Promise((_resolve, reject) => {
        abortOf(opt)?.addEventListener("abort", () => {
          abortedBySnapshot = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }) as never;
    },
  });
  try {
    inbox2.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 1,
      summaryRevision: 1,
      inbox: { ...snapshot(), summaries: { "/p": summaryOld } },
    });
    inbox2.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 1,
      revision: 2,
      summaries: [summaryNew],
    });
    // Patch gap to revision 5 -> recover() gets revision 5, summaryRevision 1.
    inbox2.receive({
      t: "inbox.patch",
      generation: "g1",
      from: 4,
      revision: 5,
      ops: [{ op: "seen", sessionID: "s5", time: 55 }],
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assertEquals(calls, 1);
    assertEquals(inbox2.state.inbox.seen.s5, 55);
    assertEquals(inbox2.state.inbox.summaries?.["/p"], summaryNew);

    // Summary gap (from 3 -> 4 when at 2) starts recovery (call 2), then
    // contiguous inbox.summaries closes the gap -> aborts recovery symmetrically.
    inbox2.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 3,
      revision: 4,
      summaries: [{ ...summaryNew, sessionCount: 9 }],
    });
    assertEquals(calls, 2);
    inbox2.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 2,
      revision: 3,
      summaries: [{ ...summaryNew, sessionCount: 8 }],
    });
    assertEquals(abortedBySummaries, false);
    inbox2.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 3,
      revision: 4,
      summaries: [{ ...summaryNew, sessionCount: 9 }],
    });
    assertEquals(abortedBySummaries, true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Another summary gap (from 5 -> 6 when at 4) starts recovery (call 3),
    // then inbox.snapshot with summaryRevision 6 clears observedSummary & aborts.
    inbox2.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 5,
      revision: 6,
      summaries: [{ ...summaryNew, sessionCount: 11 }],
    });
    assertEquals(calls, 3);
    inbox2.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 5,
      summaryRevision: 6,
      inbox: {
        ...snapshot(),
        seen: { s5: 55 },
        summaries: { "/p": { ...summaryNew, sessionCount: 11 } },
      },
    });
    assertEquals(abortedBySnapshot, true);
  } finally {
    inbox2.stop();
  }
});

Deno.test("2.468a: acceptEntityStreamRevision, acceptEntityKeyRevision, applySelectionToEntity, and canRecordOpenedInScope enforce the unified entity fence", () => {
  // Unified stream floor accepts >= and rejects <.
  assertEquals(acceptEntityStreamRevision(5, 4), false);
  assertEquals(acceptEntityStreamRevision(5, 5), true);
  assertEquals(acceptEntityStreamRevision(5, 6), true);

  // Key fence: stream allows >= (same-revision lease/selection), receipt requires >.
  assertEquals(
    acceptEntityKeyRevision({ floor: 5, incoming: 5, mode: "stream" }),
    true,
  );
  assertEquals(
    acceptEntityKeyRevision({ floor: 5, incoming: 4, mode: "stream" }),
    false,
  );
  assertEquals(
    acceptEntityKeyRevision({ floor: 5, incoming: 5, mode: "receipt" }),
    false,
  );
  assertEquals(
    acceptEntityKeyRevision({ floor: 5, incoming: 6, mode: "receipt" }),
    true,
  );

  // applySelectionToEntity decorates only the selected session and strips non-selected sessions.
  const sess: EntityState = {
    kind: "session",
    id: "s1",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const proj = presentedEntity("project", "/p", "working");
  assertEquals(
    applySelectionToEntity(
      sess,
      { sessionID: "s1", composerLink: "running", taskKey: "task:t1" },
      true,
    ),
    { ...sess, composerLink: "running", taskKey: "task:t1" },
  );
  assertEquals(
    applySelectionToEntity(
      { ...sess, composerLink: "running", taskKey: "task:t1" },
      { sessionID: "s2", composerLink: "running" },
      true,
    ),
    sess,
  );
  assertEquals(
    applySelectionToEntity(
      { ...sess, composerLink: "running" },
      undefined,
      false,
    ),
    { ...sess, composerLink: "running" },
  );
  assertEquals(
    applySelectionToEntity(
      proj,
      { sessionID: "/p", composerLink: "running" },
      true,
    ),
    proj,
  );

  // canRecordOpenedInScope requires taskScope to match activeScope when activeScope is provided.
  const id = (d: string) => d;
  assertEquals(canRecordOpenedInScope(undefined, "/a", id), false);
  assertEquals(canRecordOpenedInScope("/a", undefined, id), true);
  assertEquals(canRecordOpenedInScope("/a", "/a", id), true);
  assertEquals(canRecordOpenedInScope("/a", "/b", id), false);
});

Deno.test("2.468a: cross-directory inbox.entities arriving ahead of inbox.snapshot never corrupts prior project retainedOpenedMarks, and baseline preserves newer taskProjection removal tombstones", () => {
  let activeScope: string | undefined = "/a";
  let dirEpoch = 1;
  let viewEpoch = 1;
  const inbox = createInboxReplica(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => dirEpoch,
    undefined,
    () => activeScope,
    () => viewEpoch,
  );
  const sessA: EntityState = {
    kind: "session",
    id: "ses-a",
    state: "none",
    previous: "none",
    opened: true,
    openedAt: 10,
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  };
  const sessB: EntityState = {
    kind: "session",
    id: "ses-b",
    state: "none",
    previous: "none",
    opened: true,
    openedAt: 20,
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  };
  const taskK = entityKey("task", "task/removed");
  const taskEntity: EntityState = presentedEntity(
    "task",
    "task/removed",
    "working",
  );
  try {
    // 1. Directory /a baseline establishes taskScope="/a" and opened ses-a.
    inbox.receive({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 1,
      baseline: true,
      entities: { "session:ses-a": sessA, [taskK]: taskEntity },
      selection: { epoch: 1, sessionID: "ses-a", composerLink: "none" },
    });
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 0,
      entityRevision: 1,
      inbox: {
        ...snapshot(),
        entities: { "session:ses-a": sessA, [taskK]: taskEntity },
      },
    });
    assertEquals([...inbox.openedMarks("/a").keys()], ["ses-a"]);

    // 2. User switches to /b (activeScope="/b", epochs=2), and /b's
    // inbox.entities arrives BEFORE /b's inbox.snapshot updates taskScope.
    activeScope = "/b";
    dirEpoch = 2;
    viewEpoch = 2;
    inbox.receive({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 2,
      baseline: true,
      entities: { "session:ses-b": sessB },
      selection: { epoch: 2, sessionID: "ses-b", composerLink: "none" },
    });
    // /b's inbox.snapshot lands, updating taskScope to "/b".
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 2,
      generation: "g1",
      revision: 1,
      entityRevision: 2,
      inbox: {
        ...snapshot(),
        entities: { "session:ses-b": sessB },
      },
    });
    // Switch to /c so ses-b leaves current.inbox.entities, then inspect
    // retainedOpenedMarks for /a and /b: /a must ONLY have ses-a (never ses-b!).
    activeScope = "/c";
    dirEpoch = 3;
    viewEpoch = 3;
    inbox.receive({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 3,
      baseline: true,
      entities: {},
      selection: { epoch: 3, sessionID: null },
    });
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 3,
      generation: "g1",
      revision: 2,
      entityRevision: 3,
      inbox: {
        ...snapshot(),
        entities: {},
      },
    });
    assertEquals([...inbox.openedMarks("/a").keys()], ["ses-a"]);
    assertEquals([...inbox.openedMarks("/b").keys()], ["ses-b"]);

    // 3. Reviewer #3 tombstone protection: taskProjection writes a removal
    // tombstone for taskK at entityRevision 10, then an older baseline at
    // entityRevision 8 (> current floor 3) carrying stale taskK arrives:
    // baseline() MUST skip stale incoming taskK and preserve the tombstone!
    inbox.taskProjection({
      generation: "g1",
      revision: 5,
      entityRevision: 10,
      tasks: [],
      entities: [{ key: taskK, value: null }],
    });
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 3,
      generation: "g1",
      revision: 3,
      entityRevision: 8,
      inbox: {
        ...snapshot(),
        entities: { "session:ses-b": sessB, [taskK]: taskEntity },
      },
    });
    assertEquals(inbox.entities.get(taskK), undefined);

    // 4. Older in-flight WS inbox.entities baseline (rev 7) arriving after
    // baseline() advanced the floor to rev 8 MUST be rejected.
    inbox.receive({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 7,
      baseline: true,
      entities: { [taskK]: taskEntity },
    });
    assertEquals(inbox.entities.get(taskK), undefined);
    assertEquals(inbox.entities.get("session:ses-b")?.id, "ses-b");
  } finally {
    inbox.stop();
  }
});

Deno.test("2.471: resolveInboxBaselineTaskScope, canMergeProjectOpenedMarks, setCanonicalTaskAnswer, and deleteCanonicalTaskAnswer truth tables", () => {
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: null,
      epoch: 5,
      currentEpoch: 5,
      currentScope: "/p",
    }),
    undefined,
  );
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: "/p",
      epoch: 5,
      currentEpoch: 5,
      currentScope: "/other",
    }),
    "/p",
  );
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: "/p",
      epoch: 4,
      currentEpoch: 5,
      currentScope: "/p",
    }),
    undefined,
  );
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: "/p",
      epoch: undefined,
      currentEpoch: 5,
      currentScope: "/other",
    }),
    "/p",
  );
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: undefined,
      epoch: 5,
      currentEpoch: 5,
      currentScope: "/p",
    }),
    "/p",
  );
  assertEquals(
    resolveInboxBaselineTaskScope({
      taskDirectory: undefined,
      epoch: undefined,
      currentEpoch: 0,
      currentScope: "/p",
    }),
    undefined,
  );

  assertEquals(
    canMergeProjectOpenedMarks({
      hasLiveTasks: true,
      hasLiveOpened: false,
      source: "live",
    }),
    false,
  );
  assertEquals(
    canMergeProjectOpenedMarks({
      hasLiveTasks: false,
      hasLiveOpened: true,
      source: "cached",
    }),
    false,
  );
  assertEquals(
    canMergeProjectOpenedMarks({
      hasLiveTasks: false,
      hasLiveOpened: true,
      source: "live",
    }),
    true,
  );
  assertEquals(
    canMergeProjectOpenedMarks({
      hasLiveTasks: false,
      hasLiveOpened: false,
      source: "cached",
    }),
    true,
  );

  const resolve = (d: string) => (d === "/wt" ? "/repo" : d);
  const t1: TaskRecord = {
    id: "t1",
    directory: "/repo",
    name: "T1",
    order: 0,
    sessions: [],
  };
  const t2: TaskRecord = {
    id: "t2",
    directory: "/wt",
    name: "T2",
    order: 1,
    sessions: [],
  };
  const map = new Map<string, TaskRecord[]>([
    ["/repo", [t1]],
    ["/wt", [t1]],
    ["/other", [t1]],
  ]);
  // setCanonicalTaskAnswer deletes every colliding alias key and stores under raw scope.
  assertEquals(setCanonicalTaskAnswer(map, "/wt", [t2], resolve), "/repo");
  assertEquals([...map.keys()], ["/other", "/wt"]);
  assertEquals(map.get("/wt"), [t2]);
  assertEquals(deleteCanonicalTaskAnswer(map, "/repo", resolve), "/repo");
  assertEquals([...map.keys()], ["/other"]);
});

Deno.test("2.471: mergeProjectTasks clears pre-summary aliases, resolveTasks merges colliding keys, and explicit taskDirectory preserves raw scope rekeying", () => {
  const mkSummary = (
    directory: string,
    scopes: string[],
  ): ProjectSummary => ({
    directory,
    scopes,
    topology: {
      repoID: "repo-1",
      leafDirectory: directory,
      canonicalRoot: directory,
    },
    status: "none",
    sessionCount: null,
    unseenCount: 0,
    lastActivity: 0,
    authority: "current",
  });
  const tRepo: TaskRecord = {
    id: "t-repo",
    directory: "/repo",
    name: "Repo Task",
    order: 0,
    sessions: ["s1"],
  };
  const tWt: TaskRecord = {
    id: "t-wt",
    directory: "/wt",
    name: "WT Task",
    order: 1,
    sessions: ["s2"],
  };
  const tFresh: TaskRecord = {
    id: "t-fresh",
    directory: "/repo",
    name: "Fresh Task",
    order: 0,
    sessions: ["s3"],
  };

  // 1. Pre-summary alias insertion ("/repo" then "/wt"), followed by summaries mapping "/wt" -> "/repo".
  const inbox = createInboxReplica({
    call: () => Promise.reject(new Error("unused")),
  });
  try {
    inbox.seedProjects!([
      { directory: "/repo", tasks: [tRepo] },
      { directory: "/wt", tasks: [tWt] },
    ]);
    inbox.seed!({
      projects: [],
      summaries: { "/repo": mkSummary("/repo", ["/repo", "/wt"]) },
    });
    // Colliding pre-summary keys merge by task.id without losing tRepo.
    assertEquals(
      inbox.projectTasks("/repo")?.map((t) => t.id),
      ["t-repo", "t-wt"],
    );
    // mergeProjectTasks("/repo", [tFresh]) deletes colliding "/wt" alias and returns [tFresh].
    inbox.mergeProjectTasks!("/repo", [tFresh]);
    assertEquals(inbox.projectTasks("/repo")?.map((t) => t.id), ["t-fresh"]);
  } finally {
    inbox.stop();
  }

  // 2. Scoped baseline with explicit taskDirectory: "/checkout" while currentScope() === "/checkout/subdir"
  // preserves raw scope so inbox.summaries rekeys cleanly to "/moved".
  const rawScope = "/checkout/subdir";
  const inboxRekey = createInboxReplica(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => 3,
    undefined,
    () => rawScope,
  );
  const subTask: TaskRecord = {
    id: "t-sub",
    directory: rawScope,
    name: "Subdir Task",
    order: 0,
    sessions: ["s-sub"],
  };
  try {
    inboxRekey.receive({
      t: "inbox.snapshot",
      epoch: 3,
      taskDirectory: "/checkout",
      generation: "g-rekey",
      revision: 0,
      inbox: {
        ...snapshot(),
        tasks: [subTask],
        summaries: { "/checkout": mkSummary("/checkout", [rawScope]) },
      },
    });
    assertEquals(inboxRekey.projectTasks("/checkout"), [subTask]);
    assertEquals(inboxRekey.hasLiveTaskScope?.("/checkout"), true);
    inboxRekey.receive({
      t: "inbox.summaries",
      generation: "g-rekey",
      from: 0,
      revision: 2,
      summaries: [mkSummary("/moved", [rawScope])],
      remove: ["/checkout"],
    });
    assertEquals(inboxRekey.projectTasks("/checkout"), undefined);
    assertEquals(inboxRekey.projectTasks("/moved"), [subTask]);
    assertEquals(inboxRekey.hasLiveTaskScope?.("/moved"), true);
  } finally {
    inboxRekey.stop();
  }
});

Deno.test("2.471: 3-way baseline taskDirectory, scoped inbox.patch, targeted taskProjection, and post-welcome seedProjects/mergeProjectOpenedMarks guards", () => {
  let activeScope: string | undefined = "/projA";
  let dirEpoch = 1;
  const taskA: TaskRecord = {
    id: "t-a",
    directory: "/projA",
    name: "Task A",
    order: 0,
    sessions: ["sa"],
  };
  const taskB: TaskRecord = {
    id: "t-b",
    directory: "/projB",
    name: "Task B",
    order: 0,
    sessions: ["sb"],
  };
  const inbox = createInboxReplica(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => dirEpoch,
    undefined,
    () => activeScope,
  );
  try {
    // Seed cached tasks + opened marks for /projA and /projB before live snapshot.
    inbox.seedProjects!([
      { directory: "/projA", tasks: [taskA], openedSessions: { sa: 10 } },
      { directory: "/projB", tasks: [taskB], openedSessions: { sb: 20 } },
    ]);
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), ["t-a"]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), ["t-b"]);

    // 1. Unscoped baseline (taskDirectory: null, tasks: []) preserves cached tasks and opened marks,
    // does not tombstone /projA or /projB, and sets hasLiveTaskScope === false.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      taskDirectory: null,
      generation: "g1",
      revision: 0,
      taskRevision: 5,
      inbox: { ...snapshot(), tasks: [] },
    });
    assertEquals(inbox.hasLiveTaskScope?.("/projA"), false);
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), ["t-a"]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), ["t-b"]);
    assertEquals([...inbox.openedMarks("/projA").keys()], ["sa"]);
    // Subsequent mergeProjectTasks still succeeds (no deletion tombstones recorded).
    const taskA2: TaskRecord = { ...taskA, name: "Task A Hydrated" };
    inbox.mergeProjectTasks!("/projA", [taskA2]);
    assertEquals(inbox.projectTasks("/projA")?.[0]?.name, "Task A Hydrated");

    // 2. Scoped baseline for /projA preserves /projB tasks without tombstones and sets live scope on /projA only.
    const sessA: EntityState = {
      kind: "session",
      id: "sa",
      state: "none",
      previous: "none",
      opened: true,
      openedAt: 100,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    };
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      taskDirectory: "/projA",
      generation: "g1",
      revision: 1,
      taskRevision: 6,
      inbox: {
        ...snapshot(),
        tasks: [taskA],
        entities: { "session:sa": sessA },
      },
    });
    assertEquals(inbox.hasLiveTaskScope?.("/projA"), true);
    assertEquals(inbox.hasLiveTaskScope?.("/projB"), false);
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), ["t-a"]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), ["t-b"]);

    // 3. inbox.patch updates /projA without leaking /projB tasks into projectTasks("/projA").
    const taskAPatched: TaskRecord = { ...taskA, name: "Task A Patched" };
    inbox.receive({
      t: "inbox.patch",
      generation: "g1",
      from: 1,
      revision: 2,
      taskRevision: 7,
      ops: [{ op: "task.upsert", task: taskAPatched }],
    });
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), ["t-a"]);
    assertEquals(inbox.projectTasks("/projA")?.[0]?.name, "Task A Patched");
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), ["t-b"]);

    // 4. Late taskProjection for /projA after switching activeScope to unbaselined /projB
    // refreshes /projA without promoting /projB into liveProjectTasks.
    activeScope = "/projB";
    dirEpoch = 2;
    const taskAProjected: TaskRecord = { ...taskA, name: "Task A Projected" };
    inbox.taskProjection({
      generation: "g1",
      revision: 8,
      entityRevision: 2,
      tasks: [taskAProjected],
      entities: [],
    });
    assertEquals(inbox.projectTasks("/projA")?.[0]?.name, "Task A Projected");
    assertEquals(inbox.hasLiveTaskScope?.("/projB"), false);
    assertEquals(inbox.tasksRevalidating?.("/projB"), true);

    // 5. Reviewer #6 check: mergeProjectOpenedMarks(source: "live") with equal marks still
    // records liveOpenedScopes so a subsequent cached call cannot overwrite it.
    inbox.mergeProjectOpenedMarks!("/projB", { sb: 20 }, { source: "live" });
    inbox.mergeProjectOpenedMarks!("/projB", { stale: 1 }, {
      source: "cached",
    });
    assertEquals(inbox.openedMarks("/projB").has("sb"), true);
    assertEquals(inbox.openedMarks("/projB").has("stale"), false);

    // 6. Post-welcome seedProjects does not regress retained live tasks or live opened marks.
    inbox.receive({
      t: "welcome",
      protocol: 34,
      messages: fixtureMessagePolicy,
      requests: { ...fixtureRequests(), principal: "alice" },
      sidecar: {
        version: "test",
        build: "test",
        instance: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    });
    inbox.seedProjects!([
      {
        directory: "/projA",
        tasks: [{ ...taskA, name: "Stale IDB A" }],
        openedSessions: { staleA: 1 },
      },
      {
        directory: "/projB",
        tasks: [{ ...taskB, name: "Stale IDB B" }],
        openedSessions: { staleB: 1 },
      },
    ]);
    assertEquals(inbox.projectTasks("/projA")?.[0]?.name, "Task A Projected");
    assertEquals(inbox.projectTasks("/projB")?.[0]?.name, "Task B");
    assertEquals(inbox.openedMarks("/projA").has("sa"), true);
    assertEquals(inbox.openedMarks("/projA").has("staleA"), false);
    assertEquals(inbox.openedMarks("/projB").has("sb"), true);
    assertEquals(inbox.openedMarks("/projB").has("staleB"), false);
  } finally {
    inbox.stop();
  }
});

Deno.test("2.471: answerTasks retains admitted cross-directory tasks across inbox.patch without leaking un-admitted sibling tasks", () => {
  const activeScope = "/projA";
  const taskA: TaskRecord = {
    id: "t-a",
    directory: "/projA",
    name: "Local A",
    order: 0,
    sessions: ["sa"],
  };
  const taskB: TaskRecord = {
    id: "t-b-admitted",
    directory: "/projB",
    name: "Admitted Cross-Dir B",
    order: 1,
    sessions: ["sb-admitted"],
  };
  const taskC: TaskRecord = {
    id: "t-c-sibling",
    directory: "/projB",
    name: "Un-admitted Sibling C",
    order: 2,
    sessions: ["sc-sibling"],
  };
  const inbox = createInboxReplica(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => 1,
    undefined,
    () => activeScope,
  );
  try {
    // Seed un-admitted sibling /projB taskC before live /projA baseline.
    inbox.seedProjects!([{ directory: "/projB", tasks: [taskC] }]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), [
      "t-c-sibling",
    ]);

    // 1. Scoped baseline for /projA delivers local taskA + admitted cross-directory taskB.
    // Un-admitted sibling taskC stays in current.inbox.tasks and /projB, NOT /projA.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      taskDirectory: "/projA",
      generation: "g-cross",
      revision: 0,
      taskRevision: 1,
      inbox: {
        ...snapshot(),
        tasks: [taskA, taskB],
      },
    });
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), [
      "t-a",
      "t-b-admitted",
    ]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), [
      "t-c-sibling",
    ]);

    // 2. Patch updating taskA retains admitted cross-directory taskB and excludes taskC.
    const taskAUpdated: TaskRecord = { ...taskA, name: "Local A Updated" };
    inbox.receive({
      t: "inbox.patch",
      generation: "g-cross",
      from: 0,
      revision: 1,
      taskRevision: 2,
      ops: [{ op: "task.upsert", task: taskAUpdated }],
    });
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), [
      "t-a",
      "t-b-admitted",
    ]);
    assertEquals(inbox.projectTasks("/projA")?.[0]?.name, "Local A Updated");
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), [
      "t-c-sibling",
    ]);

    // 3. Removing admitted taskB via task.remove removes it from /projA's answer;
    // un-admitted sibling taskC still does not leak into /projA.
    inbox.receive({
      t: "inbox.patch",
      generation: "g-cross",
      from: 1,
      revision: 2,
      taskRevision: 3,
      ops: [{ op: "task.remove", id: "t-b-admitted" }],
    });
    assertEquals(inbox.projectTasks("/projA")?.map((t) => t.id), ["t-a"]);
    assertEquals(inbox.projectTasks("/projB")?.map((t) => t.id), [
      "t-c-sibling",
    ]);
  } finally {
    inbox.stop();
  }
});
