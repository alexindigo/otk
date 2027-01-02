// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import * as client from "@otk/client";
import {
  type AssistantMessage,
  DEFAULT_PREFS,
  entityKey,
  projectSessionHierarchy,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type ServerFrame,
  type TaskDestination,
} from "@otk/protocol";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { hashFor, route, sameSessionIdentity } from "../session.ts";
import {
  pendingSelectionChangesPane,
  resolveAssignedTask,
  resolveTaskSelectionTarget,
  shouldSkipRedundantExplicitRevisit,
} from "../shell-navigation.ts";
import {
  shellEntry,
  shellFixture,
  shellInfo,
  shellTask,
} from "./shell-fixture.ts";

const settled = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

Deno.test("resolveTaskSelectionTarget preserves unknown tasks and resolves known checkout ownership", () => {
  const project = { sidecarId: "local", directory: "/root" };
  assertStrictEquals(
    resolveTaskSelectionTarget(project, undefined, () => "/wrong"),
    project,
  );
  assertEquals(
    resolveTaskSelectionTarget(project, { directory: "/root" }, (d) => d),
    project,
  );
  assertEquals(
    resolveTaskSelectionTarget(
      project,
      { directory: "/child/src" },
      () => "/child",
    ),
    { sidecarId: "local", directory: "/child" },
  );
});

for (const retainedOnly of [false, true]) {
  Deno.test(`selectTask routes child-worktree ownership from ${retainedOnly ? "allTasks only" : "published tasks"}`, async () => {
    const f = fixture();
    const project = { sidecarId: "local", directory: "/p" };
    const task = shellTask("child-task", [], "/child/src");
    try {
      await settled();
      const model = f.resources.inbox("local");
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "child-task",
        revision: 0,
        inbox: { ...model.state.inbox, tasks: retainedOnly ? [] : [task] },
      });
      if (retainedOnly) {
        model.allTasks = () => [task];
        model.projectTasks = () => undefined;
        assertEquals(model.state.inbox.tasks, []);
      }
      f.resources.projectDirectory = (_sidecar, directory) =>
        directory === "/child/src" ? "/child" : directory;
      f.reply((_sidecar, method) =>
        Promise.resolve(method === "tasks.select" ? { task } : null)
      );
      await f.navigation.selectTask(project, task.id);
      await settled();
      assertEquals(f.location.hash, "#project/local/%2Fchild");
    } finally {
      f.stop();
    }
  });
}

Deno.test("project landing distinguishes an unselected project from a held default lookup", () => {
  const contents = ["loading", "empty", "items"] as const;
  for (
    const [selection, expected] of [
      [undefined, ["loading", "empty", "unselected"]],
      ["empty", ["loading", "empty", "unselected"]],
      ["loading", ["loading", "empty", "items"]],
      ["unavailable", ["unavailable", "unavailable", "unavailable"]],
    ] as const
  ) {
    assertEquals<readonly client.ProjectLandingState[]>(
      contents.map((value) => client.resolveProjectLanding(selection, value)),
      expected,
    );
  }
});

Deno.test("project landing presentation offers Discovered only without active tasks", () => {
  const rest = {
    show: true,
    signal: "rest",
    showCreateTaskAction: false,
    showDiscoveredAction: false,
  };
  const empty = {
    ...rest,
    readout: "No tasks yet. Create a task to start a session.",
    showCreateTaskAction: true,
  };
  const input = { progress: "", taskCount: 0, discoveredCount: 0 };
  const present = (
    state: client.ProjectLandingState,
    facts: Partial<typeof input> = {},
  ) => client.projectLandingPresentation({ ...input, ...facts, state });

  assertEquals(present("items", { discoveredCount: 3 }), {
    ...rest,
    show: false,
    readout: "",
  });
  assertEquals(present("loading"), {
    ...rest,
    signal: "loading",
    readout: "Loading sessions...",
  });
  assertEquals(present("loading", { progress: "Indexing sessions: 2 of 3" }), {
    ...rest,
    signal: "loading",
    readout: "Indexing sessions: 2 of 3",
  });
  assertEquals(present("unavailable", { discoveredCount: 3 }), {
    ...rest,
    readout: "Sessions unavailable. Reconnect or choose a different project.",
  });
  assertEquals(present("empty"), empty);
  assertEquals(present("unselected"), empty);
  for (const discoveredCount of [0, 3]) {
    assertEquals(present("unselected", { taskCount: 1, discoveredCount }), {
      ...rest,
      readout: "Choose a task or create a new task.",
      showCreateTaskAction: true,
    });
  }
  assertEquals(present("unselected", { discoveredCount: 3 }), {
    ...rest,
    readout: "No active tasks yet. Create a task or open Discovered sessions.",
    showCreateTaskAction: true,
    showDiscoveredAction: true,
  });
});

Deno.test("Open pane identity survives canonical route respelling, but requires the exact server and session", function openPaneIdentity() {
  const requested = route("#/local/opcv2-ses_helper")!;
  const shown = route("#/local/opcv2-ses_root/opcv2-ses_helper")!;
  assert(hashFor(shown) !== hashFor(requested));
  assert(sameSessionIdentity(shown, requested));
  assert(sameSessionIdentity(requested, shown));
  assert(!sameSessionIdentity(undefined, requested));
  assert(!sameSessionIdentity({ ...shown, sidecarId: "other" }, requested));
  assert(
    !sameSessionIdentity({ ...shown, sessionID: "opcv2-ses_other" }, requested),
  );
});

for (
  const path of [
    "sticky restore",
    "crumb navigation",
    "attention jump",
    "URL restore",
  ]
) {
  Deno.test(`2.67 shell ${path} preserves the helper destination without a helper task`, async () => {
    const f = fixture(
      path === "URL restore" ? "#/local/tstv1-selected/tstv1-helper" : "",
    );
    const project = { sidecarId: "local", directory: "/p" };
    try {
      f.entries("local", [
        shellEntry("tstv1-selected"),
        shellEntry("tstv1-helper", "/p", "tstv1-selected"),
      ]);
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "identity",
        revision: 0,
        summaryRevision: 0,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
          supervision: { "tstv1-helper": { state: "working", terminal: 0 } },
        },
      });
      if (path === "attention jump") {
        f.resources.projectSession = () =>
          Promise.resolve({ destination: "tstv1-helper" });
        f.navigation.openAttention(project);
      } else if (path !== "URL restore") {
        f.navigation.navigate({
          sidecarId: "local",
          sessionID: "tstv1-selected",
        });
        f.navigation.navigate({
          sidecarId: "local",
          sessionID: "tstv1-helper",
        });
        if (path === "sticky restore") {
          await settled(); // Accept the destination before leaving it.
          f.navigation.projectHome();
          f.navigation.openProject(project);
        }
      }
      await settled();
      f.resources.syncTabs(
        project,
        f.resources.tabSnapshot(project),
        f.session.state.selection,
      );
      const tabs = f.resources.tabs(project);
      assertEquals(f.session.state.selection?.sessionID, "tstv1-helper");
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: "tstv1-helper",
      });
      assertEquals(tabs.tabs().map((tab) => tab.id), ["discovered"]);
      assertEquals(tabs.crumbs().map((crumb) => crumb.id), [
        "tstv1-selected",
        "tstv1-helper",
      ]);
    } finally {
      f.stop();
    }
  });
}

Deno.test("accepted project memory retries failed persistence on reconnect without changing the selection", async () => {
  const f = fixture("");
  let writes = 0;
  f.reply((_id, method) => {
    if (method === "layout.location" && ++writes === 1) {
      return Promise.reject(new Error("lost location write"));
    }
    return Promise.resolve(null);
  });
  try {
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    await settled();
    assertEquals(writes, 1);
    f.welcome();
    await settled();
    assertEquals(writes, 2);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    f.navigation.projectHome();
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(writes, 2);
  } finally {
    f.stop();
  }
});

Deno.test("observing a Discovered helper keeps its root project and its own execution directory", async () => {
  const f = fixture("");
  try {
    const root = shellEntry("tstv1-root", "/root");
    const child = shellEntry("tstv1-child", "/helper", root.id);
    const hierarchy = projectSessionHierarchy([root, child], []);
    f.entries(
      "local",
      [root, child].map((entry) => ({
        ...entry,
        hierarchy: hierarchy.get(entry.id),
      })),
    );
    f.navigation.navigate({ sidecarId: "local", sessionID: child.id });
    await settled();
    assertEquals(f.navigation.state.project?.directory, "/root");
    f.navigation.observeView({
      selected: f.session.state.selection,
      directory: child.directory,
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    assertEquals(f.navigation.state.project?.directory, "/root");
    assertEquals(
      f.calls.filter((c) => c[1] === "layout.location").map((c) => c[2]),
      [{
        sidecarId: "local",
        directory: "/root",
        sessionID: child.id,
      }],
    );
    assertEquals(f.calls.filter((c) => c[1] === "projects.visit"), [
      ["local", "projects.visit", { directory: child.directory }],
    ]);
  } finally {
    f.stop();
  }
});

for (
  const change of [
    "attention",
    "new session",
    "new helper",
    "archive",
    "reconnect",
    "resync",
    "tab reorder",
  ] as const
) {
  Deno.test(`sticky accepted selection survives ${change} and project return before hydration`, async () => {
    const f = fixture("");
    const project = { sidecarId: "local", directory: "/p" };
    const selected = shellEntry("tstv1-other");
    try {
      f.entries("local", [selected, shellEntry("tstv1-selected")]);
      f.navigation.navigate({ sidecarId: "local", sessionID: selected.id });
      await settled();
      // No observeView: acceptance must persist before transcript hydration.
      assert(f.calls.some((c) =>
        c[1] === "layout.location" &&
        (c[2] as { sessionID?: string }).sessionID === selected.id
      ));
      if (change === "archive") selected.archived = true;
      const rows = [selected, shellEntry("tstv1-selected")];
      if (change === "new session") {
        rows.push({
          ...shellEntry("tstv1-new"),
          status: "busy",
          timeUpdated: 99,
        });
      }
      if (change === "new helper") {
        rows.push({
          ...shellEntry("tstv1-helper", "/p", "tstv1-selected"),
          status: "busy",
          timeUpdated: 99,
        });
      }
      if (change === "tab reorder") rows.reverse();
      f.entries("local", rows);
      const urgent = change === "attention"
        ? "tstv1-selected"
        : change === "new session"
        ? "tstv1-new"
        : change === "new helper"
        ? "tstv1-helper"
        : undefined;
      if (urgent) {
        f.resources.receive("local", {
          t: "inbox.snapshot",
          generation: "sticky",
          revision: 0,
          summaryRevision: 0,
          inbox: {
            projects: [],
            tasks: [],
            seen: {},
            finishes: {},
            pathTemplates: [],
            supervision: {
              [urgent]: {
                state: change === "attention" ? "needsYou" : "working",
                terminal: 0,
              },
            },
          },
        });
      }
      if (change === "reconnect") f.welcome();
      if (change === "resync") {
        f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
      }
      f.resources.syncTabs(
        project,
        f.resources.tabSnapshot(project),
        f.session.state.selection,
      );
      assertEquals(f.session.state.selection?.sessionID, selected.id);
      assertEquals(f.resources.tabs(project).state.sessionID, selected.id);
      f.navigation.projectHome();
      f.navigation.openProject(project);
      await settled();
      assertEquals(f.session.state.selection?.sessionID, selected.id);
      assertEquals(f.reports, []);
    } finally {
      f.stop();
    }
  });
}

Deno.test("unproven remembered sessions keep the location and show a retry without a notice", async () => {
  const f = fixture("", undefined, true, true, true);
  try {
    f.resources.receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [{
            sidecarId: "local",
            directory: "/p",
            sessionID: "tstv1-missing",
          }],
        },
      },
    });
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.session.state.selection, undefined);
    assertEquals(
      f.navigation.state.pendingSelection?.sessionID,
      "tstv1-missing",
    );
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
    assertEquals(f.reports, []);
    assert(!f.calls.some(([, method]) => method === "layout.location"));
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    await settled();
    assertEquals(f.reports, []);
    f.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-selected" },
      directory: "/p",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    f.navigation.projectHome();
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
  } finally {
    f.stop();
  }
});

Deno.test("explicit session navigation reads the target task without changing memberships during refresh", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const tasks = [
    shellTask("parent-task", ["tstv1-selected"]),
    shellTask("child-task", ["tstv1-child"]),
  ];
  const rows = [
    shellEntry("tstv1-selected"),
    shellEntry("tstv1-child", "/p", "tstv1-selected"),
  ];
  try {
    f.entries("local", rows);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "crumbs",
      revision: 0,
      summaryRevision: 0,
      inbox: { projects: [], tasks, seen: {}, finishes: {}, pathTemplates: [] },
    });
    const before = structuredClone(
      f.resources.inbox("local").state.inbox.tasks,
    );
    for (let n = 0; n < 4; n++) {
      for (
        const [sessionID, taskID] of [["tstv1-child", "parent-task"], [
          "tstv1-selected",
          "parent-task",
        ]]
      ) {
        assert(f.navigation.navigate({ sidecarId: "local", sessionID }));
        await settled();
        // The same reconciliation used by the Shell is the sole tab selection owner.
        f.resources.syncTabs(
          project,
          f.resources.tabSnapshot(project),
          f.session.state.selection,
        );
        const tabs = f.resources.tabs(project);
        assertEquals(tabs.state.selected, { kind: "task", id: taskID });
        assertEquals(tabs.state.sessionID, sessionID);
        assert(
          f.actions.location(f.session.state.selection!, sessionID).includes(
            "parent-task",
          ),
        );
        assertEquals(f.actions.inTask(f.session.state.selection!), true);
        f.entries("local", rows.map((row) => ({ ...row, timeUpdated: n + 2 })));
        assertEquals(f.resources.inbox("local").state.inbox.tasks, before);
      }
    }
    await settled();
    const taskCalls = f.calls.filter((call) =>
      String(call[1]).startsWith("tasks.") && call[1] !== "tasks.list"
    );
    assert(taskCalls.some((call) => call[1] === "tasks.destination"));
    assert(taskCalls.every((call) => call[1] === "tasks.destination"));
  } finally {
    f.stop();
  }
});

Deno.test("explicit attention clicks retain their target and supersede pending project defaults", async () => {
  const f = fixture(),
    held = Promise.withResolvers<import("@otk/protocol").ProjectDefault>();
  const intents: unknown[] = [];
  f.resources.projectSession = (project, _preferred, attention) => {
    intents.push([project.directory, attention]);
    return attention
      ? Promise.resolve({ destination: "tstv1-failed-child" })
      : held.promise;
  };
  try {
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    f.navigation.openAttention({ sidecarId: "local", directory: "/p" });
    await settled();
    held.resolve({ destination: "tstv1-selected" });
    await settled();
    assertEquals(intents, [["/p", undefined], ["/p", true]]);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-failed-child");
  } finally {
    f.stop();
  }
});

Deno.test("project return and cold restore preserve remembered sessions despite attention", async () => {
  for (const cold of [false, true]) {
    const f = fixture(cold ? "#project/local/%2Fp" : "");
    try {
      f.entries("local", [
        shellEntry("tstv1-selected"),
        shellEntry("tstv1-child", "/p", "tstv1-selected"),
        shellEntry("tstv1-urgent-root"),
        shellEntry("tstv1-blocked", "/p", "tstv1-urgent-root"),
      ]);
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "attention",
        revision: 0,
        summaryRevision: 0,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
          supervision: {
            "tstv1-selected": { state: "working", terminal: 0 },
            "tstv1-blocked": { state: "needsYou", terminal: 0 },
          },
        },
      });
      f.resources.receive("local", {
        t: "prefs",
        prefs: {
          ...DEFAULT_PREFS,
          shellLayout: {
            ...DEFAULT_PREFS.shellLayout,
            projectLocations: [{
              sidecarId: "local",
              directory: "/p",
              sessionID: "tstv1-child",
            }],
          },
        },
      });
      f.navigation.openProject({ sidecarId: "local", directory: "/p" });
      await settled();
      assertEquals(f.session.state.selection?.sessionID, "tstv1-child");
      f.resources.receive("local", {
        t: "inbox.patch",
        generation: "attention",
        from: 0,
        revision: 2,
        ops: ["tstv1-selected", "tstv1-blocked"].map((sessionID) => ({
          op: "supervision" as const,
          sessionID,
          value: { state: "none" as const, terminal: 0 },
        })),
      });
      f.external("#project/local/%2Fp");
      await settled();
      assertEquals(f.session.state.selection?.sessionID, "tstv1-child");
    } finally {
      f.stop();
    }
  }
});

Deno.test("late default results and failures cannot supersede later navigation or settings", async () => {
  const f = fixture(),
    held = Promise.withResolvers<import("@otk/protocol").ProjectDefault>();
  try {
    f.resources.projectSession = () => held.promise;
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    held.resolve({ destination: "tstv1-selected" });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    const failed = Promise.withResolvers<
      import("@otk/protocol").ProjectDefault
    >();
    f.resources.projectSession = () => failed.promise;
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    f.navigation.showSettings();
    failed.reject(new Error("retired default"));
    await settled();
    assertEquals(f.navigation.state.error, "");
  } finally {
    f.stop();
  }
});

Deno.test("default requests capture the clicked project before deferred UI state publishes it", async () => {
  const f = fixture(
    undefined,
    (initial) => ({ ...client.createState(initial), update() {} }),
  );
  const targets: unknown[] = [];
  f.resources.projectSession = (project) => {
    targets.push({ ...project });
    return Promise.resolve({ destination: "tstv1-away" });
  };
  try {
    f.navigation.openProject({ sidecarId: "local", directory: "/away" });
    await settled();
    assertEquals(targets, [{ sidecarId: "local", directory: "/away" }]);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-away");
  } finally {
    f.stop();
  }
});

function fixture(
  hash = "#/local/tstv1-selected",
  factory?: client.StateFactory,
  preferencesReady = true,
  autoStart = true,
  observeReports = false,
  draftOwner?: ReturnType<typeof client.createDrafts>,
  synchronousOpenPane = true,
) {
  const f = shellFixture({
      selected: "tstv1-selected",
      created: "tstv1-created",
    }),
    drafts = draftOwner ?? client.createDrafts(),
    messages: string[] = [];
  let consent: boolean | Promise<boolean> = true;
  let listener: (() => void) | undefined, at = 0;
  const stack: { state: unknown; hash: string }[] = [{ state: null, hash }];
  const location = { hash, pathname: "/app", search: "?a=1" },
    pushes: string[] = [];
  const hashFrom = (url: unknown) =>
    new URL(String(url), "http://localhost").hash;
  const environment: client.NavigationEnvironment = {
    location,
    history: {
      get state() {
        return stack[at].state;
      },
      replaceState(state, _unused, url) {
        location.hash = url ? hashFrom(url) : location.hash;
        stack[at] = { state, hash: location.hash };
      },
      pushState(state, _unused, url) {
        pushes.push(String(url));
        location.hash = hashFrom(url);
        stack.splice(++at, Infinity, { state, hash: location.hash });
      },
      go(delta = 0) {
        if (!stack[at + delta]) return;
        at += delta;
        location.hash = stack[at].hash;
        listener?.();
      },
    },
    listen(changed) {
      listener = changed;
      return () => {
        listener = undefined;
      };
    },
  };
  f.entries("local", [shellEntry("tstv1-selected"), shellEntry("tstv1-other")]);
  const actions = client.createSessionActions(f);
  const guard = client.createInputGuard({
    drafts,
    key: actions.key,
    transferDeleted(park) {
      const target = f.session.state.selection;
      if (!target) return;
      f.resources.sidecars.connection(target.sidecarId).attention
        .transferDeleted(
          target.sessionID,
          (id) => f.resources.entry(target.sidecarId, id),
          park,
        );
    },
    confirm: (m) => {
      messages.push(m);
      return consent;
    },
  });
  const presence = { focused: true, visible: true };
  const confirmOptions: (client.ConfirmActionOptions | undefined)[] = [];
  const formattedForkTimes: number[] = [];
  const reports: client.OperationReport[] = [];
  const dismissed: client.OperationReport[] = [];
  const navigation = client.createShellNavigation({
    ...f,
    actions,
    guard,
    drafts,
    reportOperation: observeReports
      ? (value) => {
        reports.push(value);
        return () => dismissed.push(value);
      }
      : undefined,
    environment,
    factory,
    synchronousOpenPane,
    presence: () => presence,
    confirm: (message, options) => {
      messages.push(message);
      confirmOptions.push(options);
      return consent;
    },
    forkReplyTime(at) {
      formattedForkTimes.push(at);
      return "2:35 PM";
    },
  });
  if (preferencesReady) {
    f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
  }
  if (autoStart) navigation.start();
  f.calls.length = 0;
  return {
    ...f,
    drafts,
    reports,
    dismissed,
    actions,
    guard,
    navigation,
    presence,
    location,
    pushes,
    messages,
    confirmOptions,
    formattedForkTimes,
    consent(value: boolean | Promise<boolean>) {
      consent = value;
    },
    external(next: string) {
      location.hash = next;
      stack.splice(++at, Infinity, { state: null, hash: next });
      listener?.();
    },
    welcome(server = "local", reconnect = true) {
      const item = f.servers.state.list.find((item) => item.id === server)!;
      if (reconnect) item.connectionVersion = (item.connectionVersion ?? 0) + 1;
      f.resources.receive(server, {
        t: "welcome",
        protocol: 17,
        requests: fixtureRequests(),
        messages: fixtureMessagePolicy,
        sidecar: {
          version: "test",
          build: "test",
          instance: "test",
          harness: { kind: "test", version: "1", url: "http://127.0.0.1" },
        },
      });
    },
    stop() {
      navigation.stop();
      f.session.transcripts.stop();
      f.resources.stop();
      assertEquals(listener, undefined);
    },
  };
}

for (const reopen of ["Open", "Retry"]) {
  Deno.test(`session destination lookup: ${reopen} starts fresh after failure and active Opens share`, async () => {
    const f = fixture("");
    const target = { sidecarId: "remote", sessionID: "tstv1-reopen" };
    const held = [
      Promise.withResolvers<TaskDestination>(),
      Promise.withResolvers<TaskDestination>(),
    ];
    const rpc = f.resources.sidecars.connection(target.sidecarId).rpc;
    const call = rpc.call.bind(rpc);
    let count = 0;
    rpc.call = <M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
      options?: client.RequestOptions,
    ): Promise<RpcResult<M>> => {
      if (method !== "tasks.destination") return call(method, params, options);
      return held[count++].promise as Promise<RpcResult<M>>;
    };
    try {
      const presentations: [string, client.Selection | undefined][] = [];
      const first = f.navigation.openSessionInTask(target, () => {
        presentations.push(["first", f.navigation.pane().session]);
      });
      const joined = f.navigation.openSessionInTask(target, () => {
        presentations.push(["joined", f.navigation.pane().session]);
      });
      assertEquals(count, 1);
      assertEquals(f.navigation.destinationLoad()?.phase, "loading");
      held[0].reject(new Error("First destination failed"));
      assertEquals(await Promise.all([first, joined]), [false, false]);
      assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
      const history = f.navigation.state.history.at;
      if (reopen === "Retry") {
        let phase: string | undefined;
        f.navigation.retryDestination(() => {
          phase = f.navigation.destinationLoad()?.phase;
        });
        assertEquals(phase, "loading");
      }
      const next = f.navigation.openSessionInTask(target, () => {
        presentations.push(["next", f.navigation.pane().session]);
      });
      const nextJoined = f.navigation.openSessionInTask(target, () => {
        presentations.push(["next joined", f.navigation.pane().session]);
      });
      assertEquals(count, 2);
      assertEquals(f.navigation.destinationLoad()?.phase, "loading");
      assertEquals(f.navigation.state.history.at, history);
      assertEquals(presentations, []);
      const hierarchy = projectSessionHierarchy(
        [shellEntry(target.sessionID)],
        [],
      );
      held[1].resolve({
        directory: "/p",
        hierarchy: hierarchy.get(target.sessionID)!,
        deleted: false,
      });
      assertEquals(await Promise.all([next, nextJoined]), [true, true]);
      assertEquals(presentations, [["next", target], ["next joined", target]]);
      assertEquals(f.session.state.selection?.sessionID, target.sessionID);
      assertEquals(f.navigation.destinationLoad(), undefined);
    } finally {
      f.stop();
    }
  });
}

Deno.test("failed project default retries on welcome without a new navigation intent", async () => {
  const f = fixture(),
    held = Promise.withResolvers<import("@otk/protocol").ProjectDefault>();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return reads === 1
      ? held.promise
      : Promise.resolve({ destination: "tstv1-other" });
  };
  try {
    f.external("#project/local/%2Fp");
    f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
    assertEquals(reads, 1, "a pending attempt is joined");
    held.reject(new Error("disconnected default"));
    await settled();
    f.welcome();
    await settled();
    assertEquals(reads, 2);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(f.navigation.state.error, "");
  } finally {
    f.stop();
  }
});

Deno.test("project destination Retry publishes loading before the next default lookup", async () => {
  const f = fixture("");
  const project = { sidecarId: "local", directory: "/retry" };
  const phases: (string | undefined)[] = [];
  let lookups = 0;
  const held = Promise.withResolvers<import("@otk/protocol").ProjectDefault>();
  try {
    f.resources.projectContents = () => "loading";
    f.resources.projectSession = () =>
      ++lookups === 1
        ? Promise.reject(new Error("Project lookup failed"))
        : held.promise;
    f.navigation.openProject(project);
    await settled();
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
    f.navigation.retryDestination(() => {
      phases.push(f.navigation.destinationLoad()?.phase);
      assertEquals(lookups, 1);
    });
    assertEquals(phases, ["loading"]);
    assertEquals(lookups, 2);
    held.resolve({ destination: null });
    await settled();
    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(phases, ["loading"]);
  } finally {
    f.stop();
  }
});

Deno.test("project defaults replace the pending entry even on traversal, preserving Forward", async () => {
  const f = fixture();
  try {
    const project = { sidecarId: "local", directory: "/other" };
    const { promise, resolve } = Promise.withResolvers<
      import("@otk/protocol").ProjectDefault
    >();
    f.resources.projectSession = () => promise;
    f.navigation.openProject(project);
    assertEquals(f.location.hash, "#project/local/%2Fother");
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    f.navigation.showSettings();
    assert(f.navigation.back());
    assertEquals(f.navigation.state.settings, false);
    resolve({ destination: "tstv1-selected" });
    await settled();
    assertEquals(f.location.hash, "#/local/tstv1-selected");
    assertEquals(f.navigation.state.history.at, 1);
    assertEquals(f.pushes.length, 2);
    assert(f.navigation.forward());
    assertEquals(f.location.hash, "#/local/tstv1-other");
  } finally {
    f.stop();
  }
});

Deno.test("explicit Home remains a project page on traversal without resolving a default", async () => {
  const f = fixture();
  try {
    await settled();
    const before = f.calls.filter((c) => c[1] === "navigation.default").length;
    assert(f.navigation.projectHome());
    f.navigation.openSessionInTask({
      sidecarId: "local",
      sessionID: "tstv1-other",
    });
    assert(f.navigation.back());
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.location.hash, "#project/local/%2Fp");
    assertEquals(
      f.calls.filter((c) => c[1] === "navigation.default").length,
      before,
    );
    assert(f.navigation.forward());
    assertEquals(f.location.hash, "#/local/tstv1-other");
  } finally {
    f.stop();
  }
});

Deno.test("history labels prefer the index and only fall back to recorded labels when unavailable", () => {
  const hash = "#/local/tstv1-other";
  const recorded = { hash, title: "Old title", project: "Old project" };
  const lookup = () => ({ title: "Current title", project: "Current project" });
  const unavailable = () => undefined;
  assertEquals(
    client.historyTarget({ at: 1, back: recorded }, "back", lookup),
    {
      enabled: true,
      label: "Back to Current title in Current project",
      state: "live",
    },
  );
  assertEquals(
    client.historyTarget(
      { at: 0, forward: recorded },
      "forward",
      () => ({ ...lookup(), deleted: true }),
    ),
    {
      enabled: true,
      label: "Forward to Current title in Current project (deleted)",
      state: "deleted",
    },
  );
  assertEquals(
    client.historyTarget({ at: 1, back: recorded }, "back", unavailable),
    {
      enabled: true,
      label: "Back to Old title in Old project (unavailable)",
      state: "unavailable",
    },
  );
  assertEquals(
    client.historyTarget({ at: 1, back: { hash } }, "back", unavailable).label,
    "Back to an unavailable session",
  );
  assertEquals(
    client.historyTarget(
      { at: 1, back: { hash: "#project/local/%2Fp", page: true } },
      "back",
      unavailable,
    ).label,
    "Back to the p project page",
  );
  assertEquals(
    client.historyTarget({ at: 1, back: { hash: "" } }, "back", unavailable)
      .label,
    "Back to the start page",
  );
  assertEquals(
    client.historyTarget({ at: 1, back: "unrecorded" }, "back", unavailable)
      .label,
    "Back to the previous page",
  );
  assertEquals(client.historyTarget({ at: 0 }, "forward", unavailable), {
    enabled: false,
    label: "No later session in this tab",
    state: "unknown",
  });
});

Deno.test("completed empty project defaults are not replayed by view observations or welcomes", async () => {
  const f = fixture();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return Promise.resolve({ destination: null });
  };
  try {
    f.external("#project/local/%2Fp");
    await settled();
    for (let i = 0; i < 3; i++) {
      f.navigation.observeView({
        directory: "/p",
        loading: false,
        settings: false,
        connected: true,
        finish: 0,
      });
      await settled();
    }
    f.welcome();
    await settled();
    assertEquals(reads, 1, "successful empty lookup consumes this intent");
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(reads, 2, "an explicit click starts a new intent");
  } finally {
    f.stop();
  }
});

Deno.test("failed project defaults wait for their own connection advance, not ordinary view or unrelated welcome", async () => {
  const f = fixture();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return reads === 1
      ? Promise.reject(new Error("held generation failed"))
      : Promise.resolve({ destination: null });
  };
  try {
    f.external("#project/local/%2Fp");
    await settled();
    assert(f.navigation.state.error);
    f.navigation.observeView({
      directory: "/p",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    await settled();
    assertEquals(
      reads,
      1,
      "a failed attempt is not a view-triggered retry loop",
    );
    f.welcome("remote");
    await settled();
    assertEquals(reads, 1, "another server cannot retry this default");
    f.welcome("local", false);
    await settled();
    assertEquals(reads, 1, "duplicate welcome is not another connection");
    f.welcome();
    await settled();
    assertEquals(reads, 2);
  } finally {
    f.stop();
  }
});

Deno.test("successful empty project default recovery clears its old lookup failure", async () => {
  const f = fixture();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return reads === 1
      ? Promise.reject(new Error("default lookup failed"))
      : Promise.resolve({ destination: null });
  };
  try {
    f.external("#project/local/%2Fp");
    await settled();
    assert(f.navigation.state.error);
    f.welcome();
    await settled();
    assertEquals(reads, 2);
    assertEquals<unknown>(
      f.navigation.state.error,
      "",
      "empty success is recovery too",
    );
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.location.hash, "#project/local/%2Fp");
  } finally {
    f.stop();
  }
});

Deno.test("connection advance during a pending default is joined once if that lookup then fails", async () => {
  const f = fixture(),
    held = Promise.withResolvers<import("@otk/protocol").ProjectDefault>();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return reads === 1
      ? held.promise
      : Promise.resolve({ destination: "tstv1-other" });
  };
  try {
    f.external("#project/local/%2Fp");
    f.welcome();
    assertEquals(reads, 1, "pending lookup remains joined");
    held.reject(new Error("old pending lookup failed"));
    await settled();
    assertEquals(reads, 2, "failure observes the already advanced connection");
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(f.navigation.state.error, "");
    f.welcome();
    await settled();
    assertEquals(reads, 2);
  } finally {
    f.stop();
  }
});

for (const superseded of [false, true]) {
  for (const deferred of [false, true]) {
    Deno.test(`same-project default intent waits for preferences${superseded ? " and respects a newer route" : ""}${deferred ? " with deferred view state" : ""}`, async () => {
      const f = fixture(
        undefined,
        deferred
          ? (initial) => ({ ...client.createState(initial), update() {} })
          : undefined,
        false,
      );
      const targets: unknown[] = [];
      f.resources.projectSession = (target) => {
        targets.push({ ...target });
        return Promise.resolve({ destination: "tstv1-other" });
      };
      try {
        f.navigation.openProject({ sidecarId: "local", directory: "/p" });
        assertEquals(targets, []);
        if (superseded) {
          f.navigation.navigate({
            sidecarId: "local",
            sessionID: "tstv1-selected",
          });
        }
        f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
        await settled();
        assertEquals(
          targets,
          superseded ? [] : [{ sidecarId: "local", directory: "/p" }],
        );
        assertEquals(
          f.session.state.selection?.sessionID,
          superseded ? "tstv1-selected" : "tstv1-other",
        );
      } finally {
        f.stop();
      }
    });
  }
}

Deno.test("a resolved project intent does not interrupt kept input or repeat on later frames", async () => {
  const f = fixture();
  let reads = 0;
  f.resources.projectSession = () => {
    reads++;
    return Promise.resolve({ destination: "tstv1-other" });
  };
  try {
    f.guard.mark("permissions", true);
    f.consent(false);
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(reads, 1);
    assertEquals(f.messages.length, 0);
    f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
    await settled();
    assertEquals(reads, 1, "a completed lookup consumes the captured intent");
    assertEquals(f.messages.length, 0);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    f.consent(true);
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(reads, 2, "a later explicit click is a new intent");
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
  } finally {
    f.stop();
  }
});

Deno.test("removing a direct-route server from Settings detaches before its destination resolves", async () => {
  const f = fixture("");
  const row = shellEntry("tstv1-loading");
  const target = { sidecarId: "remote", sessionID: row.id };
  const hash = "#/remote/tstv1-loading";
  const held = Promise.withResolvers<TaskDestination>();
  const rpc = f.resources.sidecars.connection(target.sidecarId).rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) =>
    method === "tasks.destination"
      ? held.promise as never
      : call(method, params, options);
  try {
    f.external(hash);
    const at = f.navigation.state.history.at;
    assertEquals(f.navigation.state.project, undefined);
    assertEquals(f.navigation.state.pendingSelection, target);
    f.navigation.showSettings();
    assertEquals(f.navigation.state.settings, true);
    assertEquals(f.navigation.state.pendingSelection, undefined);
    assertEquals(f.location.hash, hash);
    assertEquals(await f.navigation.removeServer("remote"), true);
    assertEquals(f.location.hash, "");
    assertEquals(f.navigation.state.settings, false);
    held.resolve({
      directory: row.directory,
      hierarchy: projectSessionHierarchy([row], []).get(row.id)!,
    });
    await settled();
    assertEquals(
      f.session.state.selection,
      undefined,
      "Removed server is still selected",
    );
    assertEquals(f.location.hash, "");
    assertEquals(
      f.navigation.state.history.at,
      at,
      "server removal replaces the release route",
    );
    assertEquals(
      f.calls.filter(([kind]) => kind === "open" || kind === "remove"),
      [["open", undefined], ["remove", "remote"]],
    );
  } finally {
    f.stop();
  }
});

Deno.test("removing a loading server in Settings replaces its accepted route and fences late results", async () => {
  const hash = "#/remote/tstv1-loading";
  const f = fixture(hash, undefined, true, false);
  const target = { sidecarId: "remote", sessionID: "tstv1-loading" };
  const row = shellEntry(target.sessionID, "/remote");
  const destination = Promise.withResolvers<TaskDestination>();
  const rpc = f.resources.sidecars.connection(target.sidecarId).rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) => {
    if (method !== "tasks.destination") return call(method, params, options);
    f.calls.push([target.sidecarId, method, params]);
    return destination.promise as never;
  };
  try {
    f.session.state.selection = undefined;
    f.navigation.start();
    assertEquals(f.navigation.state.pendingSelection, target);
    f.navigation.showSettings();
    assertEquals(f.navigation.state.pendingSelection, undefined);
    assertEquals(f.navigation.state.settings, true);
    assertEquals(f.location.hash, hash);

    assertEquals(await f.navigation.removeServer(target.sidecarId), true);
    assertEquals(f.location.hash, "");
    destination.resolve({
      directory: row.directory,
      hierarchy: projectSessionHierarchy([row], []).get(row.id)!,
    });
    await settled();
    assertEquals(f.location.hash, "");
    assertEquals(f.navigation.state.history.at, 0);
    assertEquals(f.navigation.state.settings, false);
    assertEquals(f.navigation.state.error, "");
    assertEquals(f.navigation.state.project, undefined);
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.calls, [
      ["remote", "tasks.destination", { sessionID: target.sessionID }],
      ["open", undefined],
      ["remove", "remote"],
    ]);
  } finally {
    f.stop();
  }
});

for (
  const scenario of [
    "root",
    "helper",
    "unresolved",
    "different root",
    "closed task",
    "tombstone",
    "index gap",
    "old connection",
  ] as const
) {
  Deno.test(`direct restore uses only confirmed unassigned index destinations: ${scenario}`, async () => {
    const id = "remote", sessionID = "tstv1-opening", rootID = "tstv1-root";
    const parent = ["helper", "unresolved", "different root"].includes(scenario)
      ? rootID
      : undefined;
    const target = {
      sidecarId: id,
      sessionID,
      ...(parent
        ? { rootID: scenario === "different root" ? "tstv1-other" : parent }
        : {}),
    };
    const f = fixture(client.hashFor(target), undefined, true, false);
    const row = shellEntry(sessionID, "/leaf", parent);
    if (scenario === "tombstone") row.deleted = { at: 3, how: "provider" };
    const rows = parent && scenario !== "unresolved"
      ? [shellEntry(rootID, "/root"), row]
      : [row];
    const task = {
      ...shellTask("closed", [sessionID], "/task"),
      closed: true as const,
      closeRevision: 7,
    };
    try {
      if (scenario === "old connection") f.entries(id, rows);
      f.session.state.selection = undefined;
      f.servers.update((draft) => {
        const server = draft.list.find((entry) => entry.id === id)!;
        server.status = "connecting";
        server.attaching = true;
      });
      f.navigation.start();
      assertEquals(f.navigation.state.pendingSelection, target);
      f.welcome(id, false);
      if (scenario !== "old connection") f.entries(id, rows);
      if (scenario === "closed task") {
        const inbox = f.resources.inbox(id).state.inbox;
        f.resources.receive(id, {
          t: "inbox.snapshot",
          generation: "restore",
          revision: 0,
          inbox: { ...inbox, tasks: [task] },
        });
      }
      if (scenario === "index gap") {
        let resnapshot = false;
        f.resources.sidecars.connection(id).send = (frame) => {
          assertEquals(frame, { t: "resnapshot" });
          resnapshot = true;
        };
        f.resources.receive(id, {
          t: "index.patch",
          rev: 2,
          ops: [],
        });
        assertEquals(resnapshot, true);
      }
      f.servers.update((draft) => {
        const server = draft.list.find((entry) => entry.id === id)!;
        delete server.attaching;
        server.status = "connected";
        server.connectionVersion = (server.connectionVersion ?? 0) + 1;
      });
      await settled();
      const calls = f.calls.filter((row) =>
        String(row[1]).startsWith("tasks.") || row[1] === "sessions.opened"
      );
      assertEquals(
        calls,
        scenario === "root" || scenario === "helper" ? [] : [
          [id, "tasks.destination", { sessionID }],
          ...(scenario === "closed task"
            ? [[id, "tasks.open", {
              id: task.id,
              sessionID,
              closeRevision: task.closeRevision,
              explicit: false,
            }]]
            : []),
        ],
      );
      assertEquals(f.session.state.selection, {
        ...target,
        ...(scenario === "closed task" ? { taskMember: true } : {}),
        ...(scenario === "tombstone" ? { metadataOnly: true } : {}),
      });
      assertEquals(f.navigation.state.project, {
        sidecarId: id,
        directory: scenario === "closed task"
          ? task.directory
          : scenario === "helper" || scenario === "different root"
          ? "/root"
          : row.directory,
      });
      assertEquals(f.navigation.state.pendingSelection, undefined);
    } finally {
      f.stop();
    }
  });
}

Deno.test("nested routes and immediate remembered leaf navigation keep exact persisted location directories", async () => {
  const f = fixture(), saved: unknown[] = [];
  const pending = Promise.withResolvers<void>();
  f.resources.rememberLocation = (location) => {
    saved.push(location);
    return pending.promise;
  };
  f.entries("local", [shellEntry("tstv1-selected", "/tree/src")]);
  f.resources.receive("local", {
    t: "inbox.snapshot",
    generation: "g",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      summaries: {
        "/tree": {
          directory: "/tree",
          status: "none",
          sessionCount: 1,
          unseenCount: 0,
          lastActivity: 2,
          authority: "current",
          scopes: ["/tree", "/tree/src"],
          topology: {
            repoID: "p",
            canonicalRoot: "/repo",
            leafDirectory: "/tree",
            parentDirectory: "/repo",
          },
        },
      },
    },
  });
  try {
    f.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-selected" },
      directory: "/tree/src",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    assertEquals(f.navigation.state.project, {
      sidecarId: "local",
      directory: "/tree",
    });
    assertEquals(saved, [{
      sidecarId: "local",
      directory: "/tree/src",
      sessionID: "tstv1-selected",
    }]);
    f.navigation.openProject({ sidecarId: "local", directory: "/other" });
    f.navigation.openProject({ sidecarId: "local", directory: "/tree" });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, "tstv1-selected");
    assertEquals(f.navigation.state.project?.directory, "/tree");
  } finally {
    pending.resolve();
    f.stop();
  }
});

Deno.test("a late catalog establishes the selected project while its transcript is still loading", async () => {
  const f = fixture("");
  const target = { sidecarId: "remote", sessionID: "tstv1-loading" };
  const row = shellEntry(target.sessionID, "/late");
  const destination = Promise.withResolvers<TaskDestination>();
  const rpc = f.resources.sidecars.connection(target.sidecarId).rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) => {
    if (method !== "tasks.destination") return call(method, params, options);
    f.calls.push([target.sidecarId, method, params]);
    return destination.promise as never;
  };
  try {
    f.external("#/remote/tstv1-loading");
    const view = {
      selected: target,
      directory: undefined,
      loading: true,
      settings: false,
      connected: true,
      finish: 0,
    };
    f.session.state.info = undefined;
    f.navigation.observeView(view);
    assertEquals(f.navigation.state.project, undefined);
    assertEquals(f.navigation.state.pendingSelection, target);
    f.entries("remote", [row]);
    assertEquals(f.navigation.state.project, undefined);
    destination.resolve({
      directory: row.directory,
      hierarchy: projectSessionHierarchy([row], []).get(row.id)!,
    });
    await settled();
    assertEquals(f.session.state.selection, target);
    assertEquals(f.navigation.state.pendingSelection, undefined);
    f.navigation.observeView({ ...view, selected: f.session.state.selection });
    assertEquals(f.navigation.state.project, {
      sidecarId: "remote",
      directory: "/late",
    });
    assertEquals(
      f.resources.projectEntries(f.navigation.state.project!).length,
      1,
    );
    assertEquals(
      f.calls,
      [
        ["remote", "tasks.destination", { sessionID: target.sessionID }],
        ["open", target],
        ["local", "layout.location", { ...target, directory: "/late" }],
      ],
      "Metadata readiness persists the accepted destination, never marks content seen or requests bodies",
    );
    assertEquals(f.location.hash, "#/remote/tstv1-loading");
  } finally {
    f.stop();
  }
});

Deno.test("task selection with no owner destination lands on task home, not a cached member", async () => {
  const f = fixture();
  const project = { sidecarId: "local", directory: "/p" };
  const task = shellTask("saved", ["tstv1-selected"]);
  try {
    await settled();
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "task-home",
      revision: 0,
      summaryRevision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    const tabs = f.resources.tabs(project);
    tabs.observeSelection("tstv1-selected");
    assertEquals(tabs.rememberedFor(task.id), "tstv1-selected");
    f.reply((_server, method) =>
      Promise.resolve(method === "tasks.select" ? { task } : null)
    );
    f.calls.length = 0;
    await f.navigation.selectTask(project, task.id);
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "tasks.select"), [[
      "local",
      "tasks.select",
      { id: task.id, preferred: "tstv1-selected" },
    ]]);
    assertEquals(f.location.hash, "#project/local/%2Fp");
    assertEquals(f.session.state.selection, undefined);
    assertEquals(tabs.state.selected, { kind: "task", id: task.id });
    assertEquals(tabs.state.sessionID, undefined);
    assertEquals(tabs.crumbs(), []);
  } finally {
    f.stop();
  }
});

for (
  const result of ["same", "cached", "different", "home", "failed"] as const
) {
  Deno.test(`an opened task session paints before tasks.select settles: ${result}`, async () => {
    const f = fixture("");
    const project = { sidecarId: "local", directory: "/p" };
    const row = shellEntry("tstv1-selected");
    const alternate = shellEntry("tstv1-other");
    const task = shellTask("main", [row.id, alternate.id]);
    const previous = shellTask("podman", []);
    const pending = Promise.withResolvers<RpcResult<"tasks.select">>();
    const former = Promise.withResolvers<RpcResult<"tasks.select">>();
    const hierarchy = projectSessionHierarchy([row, alternate], [task]);
    try {
      if (result === "cached") {
        f.entries("local", [alternate]);
        f.resources.cachedSessionPreview = (selection) =>
          selection.sessionID === row.id
            ? {
              selection,
              destination: {
                directory: row.directory,
                hierarchy: hierarchy.get(row.id)!,
                task,
              },
            }
            : undefined;
      }
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "task-preview",
        revision: 0,
        summaryRevision: 0,
        inbox: {
          ...f.resources.inbox("local").state.inbox,
          tasks: [previous, task],
          entities: {
            [entityKey("session", row.id)]: {
              kind: "session",
              id: row.id,
              state: "none",
              previous: "none",
              counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
              opened: true,
              openedAt: 1,
            },
          },
        },
      });
      assertEquals(
        f.resources.tabs(project).sessionFor(task.id),
        result === "cached" ? undefined : row.id,
      );
      f.reply((_server, method, params) => {
        if (method !== "tasks.select") return Promise.resolve(null);
        return (params as RpcParams<"tasks.select">).id === previous.id
          ? former.promise
          : pending.promise;
      });
      void f.navigation.selectTask(project, previous.id);
      assertEquals(f.navigation.destinationLoad()?.title, previous.name);
      f.calls.length = 0;
      void f.navigation.selectTask(project, task.id);
      const historyAt = f.navigation.state.history.at;
      assertEquals(f.navigation.pane().session?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);
      assertEquals(f.navigation.taskNavigation.follow(), {
        ...project,
        kind: "task",
        taskID: task.id,
        member: row.id,
      });
      assertEquals(
        f.calls.filter((call) => call[1] === "tasks.select").length,
        1,
      );
      f.navigation.observeView({
        selected: f.navigation.pane().session,
        directory: project.directory,
        settings: false,
        connected: true,
        loading: false,
        finish: 0,
      });
      assertEquals(f.calls.filter((call) => call[1] === "layout.location"), []);

      former.resolve(null);
      await settled();
      assertEquals(f.navigation.pane().session?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);

      if (result === "failed") pending.reject(new Error("Lost task reply"));
      else if (result === "home") pending.resolve({ task });
      else {
        const selected = result === "different" ? alternate : row;
        pending.resolve({
          task,
          sessionID: selected.id,
          destination: {
            directory: selected.directory,
            hierarchy: hierarchy.get(selected.id)!,
            task,
          },
        });
      }
      await settled();
      const expected = result === "same" || result === "cached"
        ? row.id
        : result === "different"
        ? alternate.id
        : undefined;
      assertEquals(f.navigation.pane().session?.sessionID, expected);
      assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
      if (result === "failed") {
        assertEquals(f.navigation.destinationLoad(), {
          title: task.name,
          phase: "unavailable",
        });
      } else {
        assertEquals(f.navigation.state.destinationLoad, undefined);
      }
      if (expected) {
        assertEquals(f.location.hash, `#/local/${expected}`);
        assertEquals(
          f.calls.filter(([kind]) => kind === "open").map(([, selection]) =>
            (selection as client.Selection | undefined)?.sessionID
          ),
          result === "different" ? [row.id, alternate.id] : [row.id],
        );
      } else {
        assertEquals(f.location.hash, "#project/local/%2Fp");
        assertEquals(f.session.state.selection, undefined);
      }
      assertEquals(f.navigation.state.history.at, historyAt);
    } finally {
      f.stop();
    }
  });
}

for (const explicit of [true, false]) {
  Deno.test(`a cached session tab paints with incomplete live ancestry: ${explicit ? "explicit" : "default"}`, async () => {
    const f = fixture();
    await settled();
    const root = shellEntry("tstv1-root");
    const row = shellEntry("tstv1-helper", "/p", root.id);
    const task = shellTask("main", [root.id]);
    const target = { sidecarId: "local", sessionID: row.id };
    const destination: TaskDestination = {
      directory: row.directory,
      hierarchy: projectSessionHierarchy([root, row], [task]).get(row.id)!,
      task,
    };
    const held = Promise.withResolvers<TaskDestination>();
    const rpc = f.resources.sidecars.connection("local").rpc;
    const call = rpc.call.bind(rpc);
    rpc.call = (method, params, options) =>
      method === "tasks.destination"
        ? held.promise as never
        : call(method, params, options);
    try {
      f.resources.cachedSessionPreview = (selection) =>
        sameSessionIdentity(selection, target)
          ? { selection, destination }
          : undefined;
      f.entries("local", [row]);
      assertEquals(
        f.resources.metadataEntry("local", row.id)?.hierarchy?.ancestry,
        "unresolved",
      );
      f.calls.length = 0;
      const opened = explicit
        ? f.navigation.openSessionInTask(target)
        : f.navigation.viewSession(target);
      assertEquals(f.navigation.pane().session?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);
      assertEquals(
        f.calls.filter(([kind]) => kind === "open").map(([, selection]) =>
          (selection as client.Selection | undefined)?.sessionID
        ),
        [row.id],
      );
      held.resolve(destination);
      assertEquals(await opened, true);
      assertEquals(f.navigation.pane().session?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);
    } finally {
      held.resolve(destination);
      f.stop();
    }
  });
}

Deno.test("local session publication clears the destination loader while a retry is pending", async () => {
  const f = fixture("");
  const root = shellEntry("tstv1-root");
  const row = shellEntry("tstv1-helper", "/p", root.id);
  const target = { sidecarId: "local", sessionID: row.id };
  const held = Promise.withResolvers<TaskDestination>();
  const rpc = f.resources.sidecars.connection("local").rpc;
  const call = rpc.call.bind(rpc);
  let lookups = 0;
  rpc.call = (method, params, options) =>
    method === "tasks.destination"
      ? ++lookups === 1
        ? Promise.reject(new Error("Lost destination reply"))
        : held.promise as never
      : call(method, params, options);
  try {
    f.entries("local", [row]);
    assertEquals(await f.navigation.viewSession(target), false);
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
    f.entries("local", [root, row]);
    f.navigation.retryDestination();
    assertEquals(lookups, 2);
    assertEquals(f.navigation.state.destinationLoad, undefined);
    assertEquals(f.navigation.pane().session?.sessionID, row.id);
  } finally {
    held.resolve({
      directory: row.directory,
      hierarchy: projectSessionHierarchy([root, row], []).get(row.id)!,
    });
    f.stop();
  }
});

for (const transport of ["pending", "offline"] as const) {
  Deno.test(`local navigation publishes before transport: ${transport}`, () => {
    const f = fixture("");
    const project = { sidecarId: "local", directory: "/p" };
    const other = { ...project, directory: "/other" };
    const row = shellEntry("tstv1-other");
    const task = shellTask("target", [row.id]);
    const entry = {
      ...row,
      hierarchy: projectSessionHierarchy([row], [task]).get(row.id)!,
    };
    const never = new Promise<never>(() => {});
    try {
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "local-navigation",
        revision: 0,
        summaryRevision: 0,
        inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
      });
      f.entries("local", [entry]);
      const rpc = f.resources.sidecars.connection("local").rpc;
      const call = rpc.call.bind(rpc);
      rpc.call = (method, params, options) => {
        if (method === "tasks.select") {
          assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
          assertEquals(f.navigation.state.destinationLoad?.title, task.name);
          assertEquals(f.session.state.selection, undefined);
          return never;
        }
        if (method === "tasks.destination") {
          assertEquals(f.session.state.selection?.sessionID, row.id);
          return never;
        }
        return call(method, params, options);
      };
      f.resources.projectSession = (target) => {
        assertEquals(f.navigation.state.project, target);
        assertEquals(f.session.state.selection, undefined);
        assertEquals(f.navigation.state.destinationLoad?.phase, "loading");
        return never;
      };
      if (transport === "offline") {
        f.servers.update((state) => state.list[0].status = "reconnecting");
      }

      void f.navigation.selectTask(project, task.id);
      assertEquals(f.navigation.taskNavigation.follow(), {
        ...project,
        kind: "task",
        taskID: task.id,
      });
      assertEquals(f.navigation.state.destinationLoad, {
        title: task.name,
        phase: "loading",
      });
      assertEquals(f.session.state.selection, undefined);

      void f.navigation.openSessionInTask({
        sidecarId: "local",
        sessionID: row.id,
      });
      assertEquals(f.session.state.selection?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);

      f.navigation.openProject(project); // Includes the same-project path.
      assertEquals(f.session.state.selection, undefined);
      assertEquals(f.navigation.state.project, project);
      assertEquals(f.navigation.state.destinationLoad?.phase, "loading");

      f.navigation.openAttention(other);
      assertEquals(f.navigation.state.project, other);
      assertEquals(f.navigation.state.destinationLoad?.phase, "loading");
    } finally {
      f.stop();
    }
  });
}

Deno.test("a failed task lookup publishes Retry loading in place before a later failure", async () => {
  const f = fixture("", undefined, true, true, true);
  const project = { sidecarId: "local", directory: "/p" };
  const task = shellTask("pending", []);
  const held = Promise.withResolvers<{ task: typeof task }>();
  let lookups = 0;
  try {
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "retry-task",
      revision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    f.reply((_server, method) => {
      if (method !== "tasks.select") return Promise.resolve(null);
      return ++lookups === 1
        ? Promise.reject(new Error("Lost task reply"))
        : lookups === 2
        ? held.promise
        : Promise.resolve({ task });
    });
    void f.navigation.selectTask(project, task.id);
    const at = f.navigation.state.history.at;
    await settled();
    assertEquals(f.navigation.state.destinationLoad?.phase, "unavailable");
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.navigation.taskNavigation.follow(), {
      ...project,
      kind: "task",
      taskID: task.id,
    });
    const publications: string[] = [];
    const published = function recordPublication() {
      publications.push(f.navigation.destinationLoad()?.phase ?? "unshown");
    };
    f.navigation.retryDestination(published);
    assertEquals(f.navigation.state.destinationLoad?.phase, "loading");
    assertEquals(publications, ["loading"]);
    assertEquals(lookups, 2);
    held.reject(new Error("Lost retry reply"));
    await settled();
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
    assertEquals(f.reports.map((report) => report.kind), [
      "failure",
      "failure",
    ]);
    assertEquals(publications, ["loading"]);
    f.navigation.retryDestination();
    await settled();
    assertEquals(f.navigation.state.destinationLoad, undefined);
    assertEquals(f.navigation.state.history.at, at);
    f.navigation.retryDestination(published);
    assertEquals(publications, ["loading"]);
    assertEquals(lookups, 3);
  } finally {
    f.stop();
  }
});

Deno.test("an accepted helper route selects the owning task without changing its native checkout", async () => {
  const f = fixture("");
  const root = shellEntry("tstv1-root", "/foreign");
  const helper = shellEntry("tstv1-helper", "/p", root.id);
  const task = shellTask("foreign", [root.id], root.directory);
  try {
    f.entries("local", [root, helper]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "foreign-task",
      revision: 0,
      summaryRevision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    const target = { sidecarId: "local", sessionID: helper.id };
    assert(await f.navigation.openSessionInTask(target));
    await settled();
    const project = { sidecarId: "local", directory: root.directory };
    const selection = f.session.state.selection;
    assertEquals(f.navigation.state.project, project);
    assertEquals(selection?.sessionID, target.sessionID);
    assertEquals(selection?.taskMember, true);
    assertEquals(f.location.hash, "#/local/tstv1-root/tstv1-helper");
    assertEquals(await f.actions.directory(target), helper.directory);
    f.resources.syncTabs(project, f.resources.tabSnapshot(project), selection);
    const tabs = f.resources.tabs(project);
    assertEquals(tabs.state.selected, { kind: "task", id: task.id });
    assertEquals(tabs.rememberedFor(task.id), helper.id);
    assertEquals(tabs.crumbs().map(({ id }) => id), [helper.id]); // D103
    assertEquals(tabs.path().map(({ id, external }) => [id, !!external]), [
      [root.id, true],
      [helper.id, false],
    ]);
    assertEquals(f.resources.tabs({ ...project, directory: "/p" }).tabs(), []);
  } finally {
    f.stop();
  }
});

function deferredOpenFixture() {
  const f = fixture("", undefined, true, true, true, undefined, false);
  const root = shellEntry("tstv1-selected");
  const helper = shellEntry("tstv1-helper", "/p", root.id);
  const target = { sidecarId: "local", sessionID: helper.id };
  const destination = Promise.withResolvers<TaskDestination>();
  const requested = Promise.withResolvers<void>();
  const writeStarted = Promise.withResolvers<void>();
  const write = Promise.withResolvers<null>();
  const rpc = f.resources.sidecars.connection("local").rpc;
  const call = rpc.call.bind(rpc);
  let lookups = 0;
  rpc.call = (method, params, options) => {
    const id = (params as { sessionID?: string }).sessionID;
    if (id === helper.id && method === "tasks.destination") {
      lookups++;
      requested.resolve();
      return destination.promise as never;
    }
    if (id === helper.id && method === "sessions.opened") {
      writeStarted.resolve();
      return write.promise as never;
    }
    return call(method, params, options);
  };
  const hub = new client.CommandHub();
  const presented: (client.Selection | undefined)[] = [];
  let committed: client.Selection | undefined;
  function commit(selection?: client.Selection) {
    committed = selection;
    f.navigation.observePane(selection);
  }
  for (const id of ["session.child", "session.open", "session.open-target"]) {
    hub.register({
      id,
      title: "Open",
      category: "Session",
      run(context) {
        function published() {
          presented.push(committed);
          context.published?.();
        }
        return id === "session.child"
          ? f.navigation.openChild(helper.id, published)
          : f.navigation.openSessionInTask(target, published);
      },
    });
  }
  return {
    ...f,
    root,
    target,
    presented,
    commit,
    open: (command: string) =>
      hub.control(command, undefined, {
        target,
        unshown: "No session opened",
        recovery: "Try again",
      }).run(),
    requested: requested.promise,
    lookups: () => lookups,
    reject: destination.reject,
    settleDestination() {
      destination.resolve({
        directory: helper.directory,
        hierarchy: projectSessionHierarchy([root, helper], []).get(helper.id)!,
      });
      return writeStarted.promise;
    },
    stop() {
      f.stop();
      write.resolve(null);
    },
  };
}

for (
  const command of ["session.child", "session.open", "session.open-target"]
) {
  Deno.test(`${command} waits for the exact committed pane after destination succeeds`, async () => {
    const f = deferredOpenFixture();
    try {
      const parent = { sidecarId: "local", sessionID: f.root.id };
      assert(await f.navigation.viewSession(parent));
      f.commit(f.navigation.pane().session);
      const opening = f.open(command);
      await f.requested;
      assertEquals(f.navigation.destinationLoad()?.phase, "loading");
      f.commit();
      await f.settleDestination();
      assert(sameSessionIdentity(f.navigation.pane().session, f.target));
      assertEquals(f.presented, []);
      const joined = f.navigation.openSessionInTask(route(f.location.hash)!);
      assertEquals(f.lookups(), 1);

      f.commit({ ...f.target, sidecarId: "remote" });
      f.commit({ ...f.target, sessionID: f.root.id });
      assertEquals(f.presented, []);

      const exact = { ...f.target, rootID: f.root.id };
      f.commit(exact);
      assertEquals(await opening, { kind: "shown" });
      assertEquals(await joined, true);
      f.commit(exact);
      assertEquals(f.presented, [exact]);
    } finally {
      f.stop();
    }
  });
}

Deno.test("Open checks the current committed pane when it becomes eligible, even without a new pane commit", async () => {
  const f = deferredOpenFixture();
  try {
    const exact = { sidecarId: "local", sessionID: f.root.id };
    assert(await f.navigation.viewSession(exact));
    f.commit(f.navigation.pane().session);
    assertEquals(await f.navigation.openSessionInTask(exact), true);
  } finally {
    f.stop();
  }
});

Deno.test("2.332 a quiet explicit revisit requires the same committed, already admitted session", () => {
  const selection = { sidecarId: "local", sessionID: "tstv1-selected" };
  const input = {
    explicit: true,
    at: 1,
    revision: 1,
    wasSettings: false,
    pendingRoute: false,
    failedRoute: false,
    pendingOpen: false,
    selection,
    pane: selection,
    committedPane: selection,
    currentSelection: { ...selection, taskMember: true as const },
    explicitlyAdmitted: client.sessionKey(
      selection.sidecarId,
      selection.sessionID,
    ),
  };
  assertEquals(shouldSkipRedundantExplicitRevisit(input), true);
  for (
    const change of [
      { explicit: false },
      { revision: 2 },
      { wasSettings: true },
      { pendingRoute: true },
      { failedRoute: true },
      { pendingOpen: true },
      { pane: undefined },
      { committedPane: { ...selection, sidecarId: "remote" } },
      { currentSelection: { ...selection, sessionID: "tstv1-other" } },
      { explicitlyAdmitted: undefined },
      { selection: { ...selection, rootID: "tstv1-root" } },
      { selection: { ...selection, metadataOnly: true as const } },
    ]
  ) {
    assertEquals(
      shouldSkipRedundantExplicitRevisit({ ...input, ...change }),
      false,
    );
  }
});

Deno.test("2.332 clicking the current assigned-task crumb keeps the explicit admission and acknowledges the revisit", async () => {
  const f = fixture("");
  const row = shellEntry("tstv1-selected");
  const target = { sidecarId: "local", sessionID: row.id };
  const task = shellTask("crumb-task", [row.id]);
  const lookups = () =>
    f.calls.filter((call) => call[1] === "tasks.destination");
  const pending: (client.Selection | undefined)[] = [];
  const unsubscribe = f.navigation.subscribe((state) => {
    pending.push(state.pendingSelection);
  });
  try {
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "crumb-current",
      revision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    f.entries("local", [
      { ...row, hierarchy: projectSessionHierarchy([row], [task]).get(row.id) },
    ]);
    assert(await f.navigation.viewSession(target));
    f.navigation.observePane(f.navigation.pane().session);
    assertEquals(f.session.state.selection, { ...target, taskMember: true });
    assert(!f.calls.some((call) => call[1] === "sessions.opened"));

    const previewLookups = lookups().length;
    assertEquals(await f.navigation.openSessionInTask(target), true);
    await settled();
    assertEquals(lookups().length, previewLookups + 1);
    assert(f.calls.some((call) => call[1] === "sessions.opened"));
    pending.length = 0;

    const revisit = f.navigation.state.revisit;
    assert(f.navigation.requestOpen(target));
    let published = false;
    const opening = f.navigation.openSessionInTask(
      target,
      () => published = true,
    );
    assert(published);
    assertEquals(await opening, true);
    await settled();
    assertEquals(lookups().length, previewLookups + 1);
    assert(pending.every((selection) => selection === undefined));
    assertEquals(f.navigation.state.revisit, revisit + 2);
  } finally {
    unsubscribe();
    f.stop();
  }
});

Deno.test("2.340 pendingSelectionChangesPane uses the server and session identity", () => {
  const current = { sidecarId: "local", sessionID: "tstv1-selected" };
  assertEquals(pendingSelectionChangesPane(undefined, undefined), false);
  assertEquals(pendingSelectionChangesPane(undefined, current), false);
  assertEquals(pendingSelectionChangesPane(current, undefined), true);
  assertEquals(
    pendingSelectionChangesPane({ ...current, rootID: "tstv1-root" }, current),
    false,
  );
  assertEquals(
    pendingSelectionChangesPane(
      { ...current, sessionID: "tstv1-other" },
      current,
    ),
    true,
  );
  assertEquals(
    pendingSelectionChangesPane({ ...current, sidecarId: "remote" }, current),
    true,
  );
});

for (const sameSession of [true, false]) {
  const destination = sameSession ? "same" : "different";
  Deno.test(`2.340 createOffer during ${destination}-session pending admission`, async () => {
    const f = fixture("");
    const row = shellEntry("tstv1-selected");
    const shown = { sidecarId: "local", sessionID: row.id };
    // One this page has never seen, so nothing can show it before admission.
    const target = sameSession
      ? shown
      : { ...shown, sessionID: "tstv1-unknown" };
    const task = shellTask("crumb-task", [row.id]);
    const held = Promise.withResolvers<TaskDestination>();
    try {
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "crumb-create-offer",
        revision: 0,
        inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
      });
      f.entries("local", [row]);
      assert(await f.navigation.viewSession(shown));
      f.navigation.observePane(f.navigation.pane().session);
      const offer = f.navigation.createOffer();
      assert(offer, "The previewed session offers creation before admission");

      const rpc = f.resources.sidecars.connection("local").rpc;
      const call = rpc.call.bind(rpc);
      rpc.call = (method, params, options) =>
        method === "tasks.destination"
          ? held.promise as never
          : call(method, params, options);
      assert(f.navigation.requestOpen(target));
      assertEquals(f.navigation.state.pendingSelection, target);
      assertEquals(
        sameSessionIdentity(f.navigation.pane().session, target),
        sameSession,
      );
      assertEquals(f.navigation.createOffer(), sameSession ? offer : undefined);
    } finally {
      f.stop();
      held.resolve({
        directory: row.directory,
        hierarchy: projectSessionHierarchy([row], [task]).get(row.id)!,
        task,
      });
    }
  });
}

Deno.test("2.457 createOffer only offers session creation inside an active task", async () => {
  const f = fixture("");
  const project = { sidecarId: "local", directory: "/p" };
  const row = shellEntry("tstv1-task-session");
  const shown = { sidecarId: "local", sessionID: row.id };
  const task = shellTask("active-task", [row.id]);
  try {
    f.navigation.openProject(project);
    assertEquals(f.navigation.taskNavigation.creation(), {
      kind: "project",
      ...project,
    });
    assertEquals(f.navigation.createOffer(), undefined);

    f.navigation.openDraft({
      kind: "new-task",
      ...project,
      draftID: "draft-new-task",
      name: "Initial setup",
    });
    assertEquals(f.navigation.createOffer(), undefined);

    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "create-offer-task-only",
      revision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    f.entries("local", [row]);
    assert(await f.navigation.viewSession(shown));
    f.navigation.observePane(f.navigation.pane().session);
    assertEquals(f.navigation.createOffer(), {
      intent: { kind: "task", ...project, taskID: task.id },
      label: "New session in this task",
    });
  } finally {
    f.stop();
  }
});

Deno.test("2.332 assigned task lookup follows destination and cache precedence", () => {
  const answer = shellTask("crumb-task", ["tstv1-selected"]);
  const inboxTask = { ...answer, name: "Inbox task" };
  const projectTask = { ...answer, name: "Project task" };
  const input = {
    taskID: answer.id,
    destinationTask: answer,
    inboxTasks: [inboxTask],
    projectTasks: [projectTask],
  };
  assertEquals(resolveAssignedTask(input), answer);
  assertEquals(
    resolveAssignedTask({ ...input, usePublished: true }),
    inboxTask,
  );
  assertEquals(
    resolveAssignedTask({ ...input, usePublished: true, inboxTasks: [] }),
    projectTask,
  );
  assertEquals(
    resolveAssignedTask({
      ...input,
      usePublished: true,
      inboxTasks: [],
      projectTasks: [],
    }),
    answer,
  );
  assertEquals(
    resolveAssignedTask({ ...input, taskID: "missing" }),
    undefined,
  );
});

for (const cached of [true, false]) {
  Deno.test(`2.332 assigned placement survives route admission with ${cached ? "only project-cached" : "no locally cached"} tasks`, async () => {
    const f = fixture("");
    const row = shellEntry("tstv1-selected");
    const target = { sidecarId: "local", sessionID: row.id };
    const task = { ...shellTask("crumb-task", [row.id]), closeRevision: 3 };
    const hierarchy = projectSessionHierarchy([row], [task]).get(row.id)!;
    const destination = { directory: row.directory, hierarchy, task };
    const inbox = f.resources.inbox("local");
    const reply = Promise.withResolvers<TaskDestination>();
    const rpc = f.resources.sidecars.connection("local").rpc;
    const call = rpc.call.bind(rpc);
    rpc.call = (method, params, options) =>
      method === "tasks.destination"
        ? reply.promise as never
        : call(method, params, options);
    try {
      if (cached) inbox.seedProjectTasks!(row.directory, [task]);
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "crumb-placement",
        revision: 0,
        inbox: { ...inbox.state.inbox, tasks: [] },
      });
      assertEquals(inbox.state.inbox.tasks, []);
      assertEquals(
        inbox.projectTasks(row.directory),
        cached ? [task] : undefined,
      );
      f.entries("local", [{ ...row, hierarchy }]);
      f.resources.projectSession = () =>
        Promise.resolve({ destination: row.id, taskDestination: destination });
      f.navigation.openProject({
        sidecarId: "local",
        directory: row.directory,
      });
      await settled();
      const placement = f.navigation.taskNavigation.follow();
      assertEquals(placement?.kind, "task");
      assertEquals(inbox.openedMarks().has(row.id), false);

      assert(f.navigation.requestOpen(target));
      await settled();
      assertEquals(
        f.navigation.taskNavigation.follow(),
        placement,
        "assigned placement must not change while tasks.destination is pending",
      );
      assertEquals(inbox.openedMarks().has(row.id), cached);
      reply.resolve(destination);
      await settled();
      assertEquals(f.navigation.taskNavigation.follow(), placement);
      assertEquals(
        f.calls.filter((call) => call[1] === "sessions.opened"),
        [["local", "sessions.opened", {
          sessionID: row.id,
          opened: true,
          task: { id: task.id, closeRevision: 3 },
        }]],
      );
    } finally {
      reply.resolve(destination);
      f.stop();
    }
  });
}

Deno.test("2.332 the first explicit revisit of a durably opened default task session is quiet", async () => {
  const f = fixture("");
  const row = shellEntry("tstv1-selected");
  const target = { sidecarId: "local", sessionID: row.id };
  const task = shellTask("crumb-task", [row.id]);
  const hierarchy = projectSessionHierarchy([row], [task]).get(row.id)!;
  const inbox = f.resources.inbox("local");
  try {
    f.entries("local", [row]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "crumb-opened",
      revision: 0,
      inbox: {
        ...inbox.state.inbox,
        tasks: [task],
        entities: {
          [entityKey("session", row.id)]: {
            kind: "session",
            id: row.id,
            state: "none",
            previous: "none",
            counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
            opened: true,
            openedAt: 1,
          },
        },
      },
    });
    f.resources.projectSession = () =>
      Promise.resolve({
        destination: row.id,
        taskDestination: { directory: row.directory, hierarchy, task },
      });
    f.navigation.openProject({ sidecarId: "local", directory: row.directory });
    await settled();
    f.navigation.observePane(f.navigation.pane().session);
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
    assertEquals(inbox.openedMarks().get(row.id), { openedAt: 1 });

    const kinds: (string | undefined)[] = [];
    const unsubscribe = f.navigation.subscribe(() => {
      kinds.push(f.navigation.taskNavigation.follow()?.kind);
    });
    const firstCall = f.calls.length;
    const revisit = f.navigation.state.revisit;
    try {
      assert(f.navigation.requestOpen(target));
      await settled();
      assertEquals(f.navigation.state.revisit, revisit + 1);
      assert(kinds.length > 0 && kinds.every((kind) => kind === "task"));
      assertEquals(
        f.calls.slice(firstCall).filter((call) =>
          call[1] === "tasks.destination"
        ),
        [],
      );
    } finally {
      unsubscribe();
    }
  } finally {
    f.stop();
  }
});

for (const successor of ["Settings", "dispose", "another route"]) {
  Deno.test(`Open is quiet when ${successor} supersedes its uncommitted pane`, async () => {
    const f = deferredOpenFixture();
    try {
      const opening = f.open("session.open");
      await f.requested;
      await f.settleDestination();
      if (successor === "Settings") f.navigation.showSettings();
      else if (successor === "dispose") f.navigation.stop();
      else {
        assert(f.navigation.navigate({
          sidecarId: "remote",
          sessionID: f.target.sessionID,
        }));
      }
      f.commit(f.target);
      assertEquals(await opening, { kind: "superseded" });
      assertEquals(f.presented, []);
      assertEquals(f.reports, []);
    } finally {
      f.stop();
    }
  });
}

Deno.test("Open still refuses when its destination lookup rejects", async () => {
  const f = deferredOpenFixture();
  try {
    const opening = f.open("session.open-target");
    await f.requested;
    f.reject(new Error("Destination rejected"));
    assertEquals((await opening).kind, "refused");
    assertEquals(f.reports.map((report) => report.kind), ["failure"]);
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");
    assertEquals(f.presented, []);
  } finally {
    f.stop();
  }
});

for (const known of [true, false]) {
  for (const successor of ["another session", "Settings"]) {
    Deno.test(`Open to a ${known ? "known" : "resolving"} session before ${successor} reports only its own presentation`, async () => {
      const f = fixture("");
      const row = shellEntry("tstv1-a");
      const other = shellEntry("tstv1-b");
      const target = { sidecarId: "local", sessionID: row.id };
      const next = { sidecarId: "local", sessionID: other.id };
      const held = Promise.withResolvers<TaskDestination>();
      const rpc = f.resources.sidecars.connection(target.sidecarId).rpc;
      const call = rpc.call.bind(rpc);
      rpc.call = (method, params, options) =>
        method === "tasks.destination" &&
          (params as RpcParams<"tasks.destination">).sessionID === row.id
          ? held.promise as never
          : call(method, params, options);
      const presentations: (client.Selection | undefined)[] = [];
      try {
        f.entries("local", known ? [row, other] : [other]);
        const opening = f.navigation.openSessionInTask(target, () => {
          presentations.push(f.navigation.pane().session);
        });
        assertEquals(f.location.hash, "#/local/tstv1-a");
        assertEquals(f.navigation.pane().session, known ? target : undefined);
        assertEquals(presentations, known ? [target] : []);
        if (known) assertEquals(await opening, true);
        if (successor === "Settings") f.navigation.showSettings();
        else assert(f.navigation.navigate(next));
        if (!known) assertEquals(await opening, client.actionSuperseded);
        held.resolve({
          directory: row.directory,
          hierarchy: projectSessionHierarchy([row], []).get(row.id)!,
        });
        await settled();
        assertEquals(presentations, known ? [target] : []);
        assertEquals(
          f.session.state.selection,
          successor === "Settings" ? (known ? target : undefined) : next,
        );
        assertEquals(f.navigation.state.pendingSelection, undefined);
      } finally {
        f.stop();
      }
    });
  }
}

Deno.test("a locally accepted task session persists only project location fields before the destination reply", async () => {
  const f = fixture("");
  const row = shellEntry("tstv1-other");
  const task = shellTask("location", [row.id]);
  const hierarchy = projectSessionHierarchy([row], [task]).get(row.id)!;
  const target = { sidecarId: "local", sessionID: row.id };
  const held = Promise.withResolvers<TaskDestination>();
  try {
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "task-location",
      revision: 0,
      inbox: { ...f.resources.inbox("local").state.inbox, tasks: [task] },
    });
    f.entries("local", [{ ...row, hierarchy }]);
    const rpc = f.resources.sidecars.connection("local").rpc;
    const call = rpc.call.bind(rpc);
    rpc.call = (method, params, options) =>
      method === "tasks.destination"
        ? held.promise as never
        : call(method, params, options);

    const presentations: string[] = [];
    const opening = f.navigation.openSessionInTask(target, () => {
      presentations.push("first");
    });
    const joined = f.navigation.openSessionInTask(target, () => {
      presentations.push("joined");
    });
    assertEquals(presentations, ["first", "joined"]);
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
    f.navigation.observeView({
      selected: f.session.state.selection,
      directory: row.directory,
      loading: true,
      settings: false,
      connected: true,
      finish: 0,
    });
    await settled();
    const writes = () => f.calls.filter((c) => c[1] === "layout.location");
    const expected = [["local", "layout.location", {
      ...target,
      directory: task.directory,
    }]];
    assertEquals(writes(), expected);
    held.resolve({ directory: row.directory, hierarchy, task });
    assertEquals(await Promise.all([opening, joined]), [true, true]);
    assertEquals(presentations, ["first", "joined"]);
    assertEquals(writes(), expected);
  } finally {
    f.stop();
  }
});

Deno.test("legacy session links show the compatibility notice without requesting native session resources", () => {
  const f = fixture("#/local/ses_legacy");
  try {
    assertEquals(
      f.navigation.state.error && f.navigation.state.error.failure?.reason,
      "This session link is from an older version. Open Sessions to choose a session.",
    );
    assertEquals(f.session.state.selection, undefined);
    assertEquals(
      f.calls.some((call) =>
        typeof call[1] === "string" &&
        /^(session\.|models\.|permission\.|question\.|usage\.)/.test(call[1])
      ),
      false,
    );
  } finally {
    f.stop();
  }
});

const forkSource = { sidecarId: "local", sessionID: "tstv1-selected" };
const forkSourceEntry = () => ({
  ...shellEntry(forkSource.sessionID),
  title: "Source",
});

function publishForkReply(f: ReturnType<typeof fixture>) {
  const projection = f.session.transcripts.restoreTarget(forkSource).projection;
  const at = Date.UTC(2026, 0, 2, 14, 35);
  const first: AssistantMessage = {
    id: "first",
    sessionID: forkSource.sessionID,
    role: "assistant",
    time: { created: at - 1000, completed: at - 500 },
    replyTo: "turn",
    agent: "build",
    model: { provider: "provider", model: "model" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: null,
    interrupted: false,
    parts: [],
  };
  projection.merge([
    first,
    { ...first, id: "last", time: { created: at - 500, completed: at } },
  ]);
  return { at, projection, boundary: { messageID: "first", lastID: "last" } };
}

Deno.test("D135 confirmFork confirms once through the stable reply boundary and fences later navigation", async () => {
  const f = fixture(undefined, undefined, true, true, true);
  try {
    f.entries("local", [forkSourceEntry(), shellEntry("tstv1-other")]);
    await settled();
    const pushCount = f.pushes.length;
    const { boundary, at } = publishForkReply(f);
    const consent = Promise.withResolvers<boolean>();
    f.consent(consent.promise);
    f.drafts.writer("local/tstv1-selected")({
      ...client.emptyDraft(),
      input: "Keep me",
    });
    f.reply((_id, method) =>
      Promise.resolve(
        method === "session.fork" ? shellInfo("tstv1-fork") : null,
      )
    );
    const pendingConsent = f.navigation.confirmFork(forkSource, boundary);
    assertEquals(f.formattedForkTimes, [at]);
    assertEquals(f.messages, [
      'Create a fork of "Source" through the reply at 2:35 PM.',
    ]);
    assertEquals(f.confirmOptions, [{
      title: "Fork session?",
      action: "Fork",
    }]);
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "session.fork"), []);
    assertEquals(f.actions.pendingWrites?.(forkSource), []);
    assertEquals(f.pushes.length, pushCount);
    assertEquals(f.reports, []);
    consent.resolve(true);
    await pendingConsent;
    assertEquals(f.calls.filter((call) => call[1] === "session.fork"), [[
      "local",
      "session.fork",
      { sessionID: forkSource.sessionID, through: "last" },
    ]]);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-fork");
    assertEquals(f.reports, []);
    assertEquals(f.drafts.get("local/tstv1-fork").input, "");
    assertEquals(f.drafts.get("local/tstv1-selected").input, "Keep me");
    const held = Promise.withResolvers<unknown>();
    f.reply((_id, method) =>
      method === "session.fork" ? held.promise : Promise.resolve(null)
    );
    const pending = f.navigation.confirmFork(forkSource);
    assertEquals(
      f.messages.at(-1),
      'Create a fork of "Source" using the whole session.',
    );
    await settled();
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    held.resolve(shellInfo("tstv1-late-fork"));
    await pending;
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(f.reports, []);
  } finally {
    f.stop();
  }
});

Deno.test("confirmFork keeps the forked session in the same task crumb strip immediately and allows switching back", async () => {
  const f = fixture(undefined, undefined, true, true, true);
  try {
    const task = shellTask("main", [forkSource.sessionID]);
    const baseSource = {
      ...forkSourceEntry(),
      title: "PDF digest into topic markdown files",
    };
    const sourceEntry = {
      ...baseSource,
      hierarchy: projectSessionHierarchy([baseSource], [task]).get(
        forkSource.sessionID,
      ),
    };
    const forkID = "tstv1-fork";
    const forkInfo = {
      ...shellInfo(forkID),
      title: "PDF digest into topic markdown files (fork #1)",
    };
    const updatedTask = {
      ...task,
      sessions: [forkSource.sessionID, forkID],
    };
    const baseFork = {
      ...shellEntry(forkID),
      title: forkInfo.title,
    };
    const forkHierarchy = projectSessionHierarchy(
      [baseSource, baseFork],
      [updatedTask],
    ).get(forkID)!;
    f.entries("local", [sourceEntry]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fork-test",
      revision: 0,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [task],
        entities: {
          [entityKey("session", forkSource.sessionID)]: {
            kind: "session",
            id: forkSource.sessionID,
            state: "none",
            previous: "none",
            opened: true,
            openedAt: 1,
            counts: { working: 0, blocked: 0, finished: 0, unseen: 0 },
          },
        },
      },
    });
    f.navigation.taskNavigation.accept({
      sidecarId: "local",
      directory: "/p",
      kind: "task",
      taskID: task.id,
      member: forkSource.sessionID,
    });
    await settled();
    f.consent(true);
    const rpc = f.resources.sidecars.connection("local").rpc;
    const baseCall = rpc.call.bind(rpc);
    rpc.call = (<M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
    ) => {
      if (
        method === "tasks.destination" &&
        (params as { sessionID?: string })?.sessionID === forkID
      ) {
        return Promise.resolve({
          directory: "/p",
          task: updatedTask,
          hierarchy: forkHierarchy,
        }) as Promise<RpcResult<M>>;
      }
      return baseCall(method, params);
    }) as typeof rpc.call;
    f.reply((_id, method) => {
      if (method === "session.fork") return Promise.resolve(forkInfo);
      return Promise.resolve(null);
    });
    await f.navigation.confirmFork(forkSource);
    await settled();

    // Still before index entry or inbox.patch delivers forkID, the fork must
    // stay in task "main" and appear as the current clickable crumb.
    assertEquals(f.navigation.taskNavigation.follow(), {
      sidecarId: "local",
      directory: "/p",
      kind: "task",
      taskID: task.id,
      member: forkID,
    });
    const immediate = f.navigation.taskNavigation.current([]);
    assertEquals(
      immediate.crumbs.map((c) => [c.key, c.current, c.required]),
      [[forkSource.sessionID, false, false], [forkID, true, true]],
    );

    // Once inbox + index deliver the fork, switching back to source keeps both.
    f.entries("local", [
      sourceEntry,
      { ...baseFork, hierarchy: forkHierarchy },
    ]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fork-test",
      revision: 1,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [updatedTask],
        entities: {
          [entityKey("session", forkSource.sessionID)]: {
            kind: "session",
            id: forkSource.sessionID,
            state: "none",
            previous: "none",
            opened: true,
            openedAt: 1,
            counts: { working: 0, blocked: 0, finished: 0, unseen: 0 },
          },
          [entityKey("session", forkID)]: {
            kind: "session",
            id: forkID,
            state: "none",
            previous: "none",
            opened: true,
            openedAt: 2,
            counts: { working: 0, blocked: 0, finished: 0, unseen: 0 },
          },
        },
      },
    });
    f.navigation.navigate(forkSource);
    await settled();
    const backToSource = f.navigation.taskNavigation.current([{
      id: forkSource.sessionID,
      kind: "member",
      helper: false,
      depth: 0,
      status: "none",
    }]);
    assertEquals(
      backToSource.crumbs.map((c) => [c.key, c.current]),
      [[forkSource.sessionID, true], [forkID, false]],
    );
  } finally {
    f.stop();
  }
});

for (
  const scenario of [
    { name: "cancels without consent" },
    {
      name: "cancels when the source changed",
      reason: /source session changed/,
    },
    {
      name: "cancels when the source was deleted",
      reason: /source session was deleted/,
    },
    { name: "cancels when the view intent changed", reason: /view changed/ },
    {
      name: "cancels when the reply boundary changed",
      reason: /source session changed/,
    },
  ] as const
) {
  Deno.test(`D135 confirmFork ${scenario.name} without admitting a write`, async () => {
    const f = fixture(undefined, undefined, true, true, true);
    try {
      f.entries("local", [forkSourceEntry(), shellEntry("tstv1-other")]);
      await settled();
      const consent = Promise.withResolvers<boolean>();
      f.consent(consent.promise);
      const reply = scenario.name === "cancels when the reply boundary changed"
        ? publishForkReply(f)
        : undefined;
      const pending = f.navigation.confirmFork(forkSource, reply?.boundary);
      assertEquals(f.messages.length, 1);
      assertEquals(f.actions.pendingWrites?.(forkSource), []);
      switch (scenario.name) {
        case "cancels when the source changed":
          f.entries("local", [{ ...forkSourceEntry(), title: "Renamed" }]);
          break;
        case "cancels when the source was deleted":
          f.entries("local", [{
            ...forkSourceEntry(),
            deleted: { at: 3, how: "provider" },
          }]);
          break;
        case "cancels when the view intent changed":
          f.navigation.navigate({
            sidecarId: "local",
            sessionID: "tstv1-other",
          });
          break;
        case "cancels when the reply boundary changed":
          reply!.projection.reset([]);
          break;
      }
      const reason = scenario.reason;
      consent.resolve(reason !== undefined);
      await pending;
      assertEquals(f.calls.filter((call) => call[1] === "session.fork"), []);
      assertEquals(f.actions.pendingWrites?.(forkSource), []);
      if (reason !== undefined) {
        assertEquals(f.reports.map(({ title }) => title), [
          "Session not forked",
        ]);
        assert(reason.test(f.reports[0].facts?.reason ?? ""));
      } else assertEquals(f.reports, []);
    } finally {
      f.stop();
    }
  });
}

Deno.test("D135 confirmFork refuses corrupt or unknown reply boundaries without offering a whole fork", async () => {
  const f = fixture(undefined, undefined, true, true, true);
  try {
    f.entries("local", [forkSourceEntry()]);
    const { boundary } = publishForkReply(f);
    for (const lastID of ["", "unknown"]) {
      await f.navigation.confirmFork(forkSource, { ...boundary, lastID });
    }
    assertEquals(f.messages, []);
    assertEquals(f.calls.filter((call) => call[1] === "session.fork"), []);
    assertEquals(f.reports.map(({ facts }) => facts?.reason), [
      "The reply boundary is no longer available.",
      "The reply boundary is no longer available.",
    ]);
  } finally {
    f.stop();
  }
});
Deno.test("shell navigation owns route state, unknown-server errors, project visits and subscriptions", async () => {
  const f = fixture();
  let changes = 0;
  const release = f.navigation.subscribe(() => changes++);
  f.external("#project/local/%2Fempty");
  await settled();
  assertEquals(f.navigation.state.project, {
    sidecarId: "local",
    directory: "/empty",
  });
  assertEquals(f.session.state.selection, undefined);
  assertEquals(f.calls.filter((c) => c[1] === "projects.visit"), [[
    "local",
    "projects.visit",
    { directory: "/empty" },
  ]]);
  f.external("#/unknown/tstv1-session");
  assertEquals(
    f.navigation.state.error && f.navigation.state.error.failure?.reason,
    "The URL refers to an unknown server. Add it in Settings.",
  );
  assertEquals(f.navigation.state.project, undefined);
  assertEquals(f.session.state.selection, undefined);
  f.navigation.fail(new Error("plain failure"));
  assertEquals(
    f.navigation.state.error && f.navigation.state.error.failure?.reason,
    "OTK has no further details",
  );
  f.navigation.clearError();
  assertEquals(f.navigation.state.error, "");
  assert(changes > 0);
  release();
  f.stop();
});
Deno.test("project-only routes defer visits until connected and retain view-only bookkeeping after reload", async () => {
  const f = fixture();
  try {
    f.servers.state.list[0].status = "reconnecting";
    f.external("#project/local/%2Fdiscovered");
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "projects.visit"), []);
    f.servers.state.list[0].status = "connected";
    const view = {
      selected: undefined,
      directory: "/discovered",
      connected: true,
      loading: false,
      settings: false,
      finish: 0,
    };
    f.navigation.observeView(view);
    f.navigation.observeView(view);
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "projects.visit"), [[
      "local",
      "projects.visit",
      { directory: "/discovered" },
    ]]);
    assertEquals(f.navigation.state.error, "");
  } finally {
    f.stop();
  }
});
Deno.test("shell navigation clears transient view marks, not draft custody, on selection change", () => {
  const f = fixture();
  f.guard.mark("permissions", true);
  f.consent(false);
  assertEquals(
    f.navigation.navigate({
      sidecarId: "local",
      sessionID: "tstv1-selected",
      rootID: "tstv1-hint",
    }),
    true,
  );
  assertEquals(f.messages, []);
  assertEquals(f.guard.dirty("permissions"), true);
  assertEquals(
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" }),
    true,
  );
  assertEquals(f.guard.dirty("permissions"), false);
  assertEquals(f.messages, []);
  f.stop();
});
Deno.test("child navigation accepts the route without prompting for kept input", async () => {
  const f = fixture();
  f.entries("local", [shellEntry("tstv1-selected"), shellEntry("tstv1-other")]);
  assert(
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-selected" }),
  );
  f.guard.mark("permissions", true);
  f.consent(false);
  const presentations: (client.Selection | undefined)[] = [];
  assertEquals(
    await f.navigation.openChild("tstv1-other", () => {
      presentations.push(f.navigation.pane().session);
    }),
    true,
  );
  assertEquals(presentations, [{
    sidecarId: "local",
    sessionID: "tstv1-other",
  }]);
  assertEquals(f.location.hash, "#/local/tstv1-other");
  assertEquals(f.messages, []);
  f.stop();
});
Deno.test("shell navigation normalizes roots and same-session reselection visits without another push", async () => {
  const f = fixture();
  f.entries("local", [
    shellEntry("tstv1-root"),
    shellEntry("tstv1-middle", "/p", "tstv1-root"),
    shellEntry("tstv1-leaf", "/p", "tstv1-middle"),
  ]);
  assert(
    f.navigation.navigate({
      sidecarId: "local",
      sessionID: "tstv1-leaf",
      rootID: "tstv1-middle",
    }),
  );
  assertEquals(f.location.hash, "#/local/tstv1-root/tstv1-leaf");
  await settled();
  const count = f.pushes.length;
  assert(
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-leaf" }),
  );
  f.navigation.observeView({
    selected: f.session.state.selection,
    directory: "/p",
    loading: false,
    settings: false,
    connected: true,
    finish: 0,
  });
  await settled();
  assertEquals(f.pushes.length, count);
  assertEquals(f.calls.filter((c) => c[1] === "sessions.seen"), [[
    "local",
    "sessions.seen",
    { sessionID: "tstv1-leaf", terminal: 0 },
  ]]);
  f.navigation.openChild("tstv1-unknown");
  assertEquals(f.location.hash, "#/local/tstv1-root/tstv1-unknown");
  f.stop();
});
Deno.test("an explicit open of a restored helper is not deduplicated with its URL", async () => {
  const root = "tstv1-root", helper = "tstv1-helper";
  const f = fixture(`#/local/${root}/${helper}`);
  try {
    f.entries("local", [shellEntry(root), shellEntry(helper, "/p", root)]);
    await settled();
    assertEquals(f.session.state.selection?.sessionID, helper);
    const opens = () => f.calls.filter((call) => call[1] === "sessions.opened");
    assertEquals(opens(), [], "restoring the URL is not an explicit open");
    const pushes = f.pushes.length;
    const first = f.navigation.openChild(helper);
    const second = f.navigation.openChild(helper);
    assertEquals(await Promise.all([first, second]), [true, true]);
    await settled();
    assertEquals(f.pushes.length, pushes);
    assertEquals(opens(), [[
      "local",
      "sessions.opened",
      { sessionID: helper, opened: true },
    ]]);
  } finally {
    f.stop();
  }
});
Deno.test("D103 viewing an exact session does not record Open", async () => {
  const f = fixture("");
  const root = shellEntry("tstv1-selected");
  const helper = shellEntry("tstv1-helper", "/p", root.id);
  const target = { sidecarId: "local", sessionID: helper.id };
  try {
    f.entries("local", [root, helper]);
    assert(f.navigation.navigate(target));
    await settled();
    assertEquals(f.session.state.selection?.sessionID, helper.id);
    assertEquals(f.calls.filter((call) => call[1] === "sessions.opened"), []);
    assert(await f.navigation.openSessionInTask(target));
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "sessions.opened"), [[
      "local",
      "sessions.opened",
      { sessionID: helper.id, opened: true },
    ]]);
  } finally {
    f.stop();
  }
});
Deno.test("shell navigation opens existing project roots or project-only hashes and home", async () => {
  const f = fixture();
  f.navigation.showSettings();
  f.navigation.openProject({ sidecarId: "local", directory: "/empty" });
  assertEquals(f.location.hash, "#project/local/%2Fempty");
  assertEquals(f.navigation.state.settings, false);
  f.entries("local", [shellEntry("tstv1-selected"), shellEntry("tstv1-other")]);
  f.navigation.openProject({ sidecarId: "local", directory: "/p" });
  await settled();
  assertEquals(f.location.hash, "#/local/tstv1-selected");
  f.navigation.showSettings();
  const count = f.pushes.length;
  f.navigation.openProject({ sidecarId: "local", directory: "/p" });
  assertEquals(f.pushes.length, count);
  assertEquals(f.navigation.state.settings, false);
  assertEquals(f.navigation.projectHome(), true);
  assertEquals(f.location.hash, "#project/local/%2Fp");
  await settled();
  assertEquals(
    f.session.state.selection,
    undefined,
    "Home is an explicit project page, not another default intent",
  );
  f.stop();
});
Deno.test("project memory restores exact helpers through guarded navigation and rejects stale project identities", async () => {
  const f = fixture("");
  try {
    f.entries("local", [
      shellEntry("tstv1-selected"),
      shellEntry("tstv1-helper", "/p", "tstv1-selected"),
      shellEntry("tstv1-away", "/away"),
    ]);
    f.resources.receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [{
            sidecarId: "local",
            directory: "/p",
            sessionID: "tstv1-helper",
          }, {
            sidecarId: "local",
            directory: "/away",
            sessionID: "tstv1-selected",
          }],
        },
      },
    });
    f.navigation.openProject({ sidecarId: "local", directory: "/away" });
    await settled();
    assertEquals(f.location.hash, "#/local/tstv1-away");
    f.guard.mark("permissions", true);
    f.consent(false);
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.location.hash, "#/local/tstv1-selected/tstv1-helper");
    assertEquals(f.messages, []);
  } finally {
    f.stop();
  }
});
Deno.test("pending location writes bridge fast switches without accepting older preference broadcasts", async () => {
  const f = fixture(), held = Promise.withResolvers<unknown>();
  try {
    f.entries("local", [
      shellEntry("tstv1-selected"),
      shellEntry("tstv1-other"),
      shellEntry("tstv1-away", "/away"),
    ]);
    f.reply((_id, method) =>
      method === "layout.location" ? held.promise : Promise.resolve(null)
    );
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    await settled();
    f.navigation.observeView({
      selected: f.session.state.selection,
      directory: "/p",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
    f.navigation.openProject({ sidecarId: "local", directory: "/away" });
    f.navigation.openProject({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.location.hash, "#/local/tstv1-other");
    held.resolve(null);
    await settled();
  } finally {
    f.stop();
  }
});
Deno.test("cancelled Deleted recovery clears the intent before a late create receipt", async () => {
  const drafts = client.createDrafts(undefined, {
    scope: "cancel-recovery",
    unavailable() {},
    savePrompts() {},
  });
  const f = fixture(undefined, undefined, true, true, false, drafts);
  const target = { sidecarId: "local", sessionID: "tstv1-selected" };
  const original = {
    messageID: "msg_12345678901234567890",
    session: "local/tstv1-selected",
    phase: "not-sent" as const,
    content: { ...client.emptyDraft(), input: "Recover me" },
  };
  drafts.prompts!.restore([original]);
  const created = {
    task: shellTask("task", ["tstv1-created"]),
    session: shellInfo("tstv1-created"),
  };
  const late = Promise.withResolvers<typeof created>();
  try {
    const deleted = {
      ...shellEntry(target.sessionID),
      deleted: { at: 3, how: "provider" as const },
    };
    f.entries("local", [deleted]);
    f.navigation.navigate(target);
    await settled();
    f.session.state.deleted = deleted;
    f.reply((_sidecar, method) =>
      method === "tasks.createSession" ? late.promise : Promise.resolve(null)
    );
    const before = f.location.hash;
    const pending = f.navigation.recoverDeletedPrompt(target, original);
    assertEquals(f.navigation.state.recoveringPrompt, original.messageID);
    f.navigation.cancelDeletedRecovery();
    assertEquals(f.navigation.state.recoveringPrompt, undefined);
    late.resolve(created);
    await pending;
    assertEquals(drafts.prompts!.get(original.messageID), original);
    assertEquals(drafts.prompts!.draft("local/tstv1-created"), undefined);
    assertEquals(f.location.hash, before);
  } finally {
    f.stop();
  }
});

Deno.test("creating preserves the previous draft; removing its server asks first", async () => {
  const f = fixture();
  await settled();
  f.drafts.writer(f.actions.key())({
    ...client.emptyDraft(),
    editor: { text: "keep" },
  });
  f.consent(false);
  const key = f.actions.key();
  f.reply((_id, method) =>
    Promise.resolve(
      method === "tasks.createSession"
        ? {
          task: shellTask("task", ["tstv1-created"]),
          session: shellInfo("tstv1-created"),
        }
        : null,
    )
  );
  await f.navigation.dispatchCreate({
    kind: "project",
    sidecarId: "local",
    directory: "/p",
  });
  assertEquals(f.calls.some((row) => row[1] === "tasks.createSession"), true);
  assertEquals(f.drafts.current(key).editor, { text: "keep" });
  assertEquals(f.messages, []);
  f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-selected" });
  await settled();
  assertEquals(await f.navigation.removeServer("local"), false);
  assertEquals(f.drafts.current(key).editor, { text: "keep" });
  f.consent(true);
  assertEquals(await f.navigation.removeServer("local"), true);
  assertEquals(f.calls.at(-1), ["remove", "local"]);
  f.stop();
});

Deno.test("removing a background server protects and disposes all its draft custody", async () => {
  const f = fixture();
  try {
    await settled();
    const parked = client.sessionKey("remote", "tstv1-parked");
    const editing = client.sessionKey("remote", "tstv1-background");
    const neighbor = client.sessionKey("remote-extra", "tstv1-background");
    f.drafts.writer(parked)({
      ...client.emptyDraft(),
      input: "Parked remotely",
    });
    f.drafts.parkDeleted(parked);
    f.drafts.writer(editing)({
      ...client.emptyDraft(),
      input: "Draft remotely",
    });
    f.drafts.writer(neighbor)({ ...client.emptyDraft(), input: "Keep this" });
    f.consent(false);
    assertEquals(await f.navigation.removeServer("remote"), false);
    assertEquals(f.calls.some((call) => call[0] === "remove"), false);
    assertEquals(f.drafts.recoveries(parked).length, 1);
    assertEquals(f.drafts.current(editing).input, "Draft remotely");
    f.consent(true);
    assertEquals(await f.navigation.removeServer("remote"), true);
    assertEquals(f.drafts.recoveries(parked), []);
    assertEquals(f.drafts.current(editing).input, "");
    assertEquals(f.drafts.current(neighbor).input, "Keep this");
    assertEquals(f.messages.length, 2);
  } finally {
    f.stop();
  }
});

function waitingFixture() {
  const f = fixture("", undefined, true, true, true);
  const scope = { kind: "other", id: "other" } as const;
  const desired = {
    mode: "container",
    scope,
    template: "opencode-debian",
  } as const;
  f.resources.projectExecutionTarget = () => ({
    scope,
    setting: { mode: "container", template: desired.template },
    desired,
  });
  const requests: {
    server: string;
    params: RpcParams<"tasks.createSession">;
    signal: AbortSignal;
    reject(reason: Error): void;
  }[] = [];
  for (const id of ["local", "remote"]) {
    const rpc = f.resources.sidecars.connection(id).rpc;
    const call = rpc.call.bind(rpc);
    rpc.call = <M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
      options?: client.RequestOptions,
    ): Promise<RpcResult<M>> => {
      if (method !== "tasks.createSession") {
        return call(method, params, options);
      }
      const signal = options?.signal;
      assert(signal);
      const held = Promise.withResolvers<RpcResult<M>>();
      requests.push({
        server: id,
        params: params as RpcParams<"tasks.createSession">,
        signal,
        reject: held.reject,
      });
      signal.addEventListener("abort", () => held.reject(signal.reason), {
        once: true,
      });
      return held.promise;
    };
  }
  return { ...f, requests, desired };
}

Deno.test("pending creation: removing the failed server retires its notice and admits the next server", async () => {
  const f = waitingFixture();
  const a = { kind: "project", sidecarId: "remote", directory: "/p" } as const;
  const b = { ...a, sidecarId: "local" };
  try {
    f.navigation.taskNavigation.accept(a);
    const waiting = f.navigation.dispatchCreate(a);
    f.requests[0].reject(new Error("A failed"));
    await waiting;
    const report = f.reports[0];
    assert(report.pendingCreation);
    assert(f.navigation.canOpenPendingCreation(report.pendingCreation));
    assertEquals(await f.navigation.removeServer(a.sidecarId), true);
    assertEquals(f.dismissed, [report]);
    assertEquals(f.navigation.taskNavigation.current().pending, undefined);
    assertEquals(
      f.navigation.canOpenPendingCreation(report.pendingCreation),
      false,
    );
    f.navigation.taskNavigation.accept(b);
    const next = f.navigation.dispatchCreate(b);
    assertEquals(f.requests.map(({ server }) => server), [
      a.sidecarId,
      b.sidecarId,
    ]);
    assertEquals(
      f.navigation.taskNavigation.current().pending?.phase,
      "pending",
    );
    f.navigation.cancelCreation();
    await next;
  } finally {
    f.navigation.cancelCreation();
    f.stop();
  }
});

Deno.test("pending creation: removing a waiting server preserves the other server's Waiting, Retry and Cancel", async () => {
  const f = waitingFixture();
  const b = { kind: "project", sidecarId: "local", directory: "/p" } as const;
  const a = { ...b, sidecarId: "remote" };
  try {
    f.navigation.taskNavigation.accept(b);
    const onA = f.navigation.dispatchCreate(a);
    const onB = f.navigation.dispatchCreate(b);
    assertEquals(f.requests.map(({ server }) => server), [
      a.sidecarId,
      b.sidecarId,
    ]);
    const id = f.navigation.taskNavigation.current().pending?.id;
    assert(id);
    assertEquals(await f.navigation.removeServer(a.sidecarId), true);
    await onA;
    assert(f.requests[0].signal.aborted);
    assertEquals(f.requests[1].signal.aborted, false);
    assertEquals(f.navigation.taskNavigation.current().pending?.id, id);
    assertEquals(
      f.navigation.taskNavigation.current().pending?.phase,
      "pending",
    );
    f.requests[1].reject(new Error("B failed"));
    await onB;
    assertEquals(f.reports.length, 1);
    assertEquals(f.reports[0].pendingCreation?.pendingID, id);
    assertEquals(
      f.navigation.taskNavigation.current().pending?.phase,
      "failed",
    );
    f.navigation.retryCreation();
    assertEquals(
      f.navigation.taskNavigation.current().pending?.phase,
      "pending",
    );
    assertEquals(f.navigation.taskNavigation.current().pending?.id, id);
    assertEquals(f.requests[2].server, b.sidecarId);
    assertEquals(f.requests[2].params, {
      directory: b.directory,
      waitFor: f.desired,
    });
    assertEquals(f.dismissed, [f.reports[0]]);
    f.navigation.cancelCreation();
    assert(f.requests[2].signal.aborted);
    assertEquals(f.navigation.taskNavigation.current().pending, undefined);
  } finally {
    f.navigation.cancelCreation();
    f.stop();
  }
});

for (const change of ["edit", "fill", "create"]) {
  Deno.test(`server removal keeps a draft changed during confirmation: ${change}`, async () => {
    const f = fixture();
    try {
      await settled();
      const existing = client.sessionKey("remote", "tstv1-parked");
      const key = client.sessionKey("remote", "tstv1-background");
      const write = (text: string) => ({ ...client.emptyDraft(), input: text });
      f.drafts.writer(existing)(write("This draft triggers confirmation"));
      if (change !== "create") {
        f.drafts.writer(key)(write(change === "edit" ? "Original draft" : ""));
      }
      const held = Promise.withResolvers<boolean>();
      f.consent(held.promise);
      const removing = f.navigation.removeServer("remote");
      assertEquals(f.messages, [
        "Discard your unsent input before removing this server?",
      ]);
      f.drafts.writer(key)(write("Written after the question opened"));
      held.resolve(true);
      assertEquals(await removing, false);
      assertEquals(f.calls.some((call) => call[0] === "remove"), false);
      assertEquals(
        f.drafts.current(key).input,
        "Written after the question opened",
      );
      f.consent(true);
      assertEquals(await f.navigation.removeServer("remote"), true);
      assertEquals(f.messages.length, 2);
      assertEquals(f.drafts.current(key).input, "");
    } finally {
      f.stop();
    }
  });
}
for (const rejected of [false, true]) {
  Deno.test(`shell navigation later intent supersedes pending creation ${rejected ? "failure" : "success"}`, async () => {
    const f = fixture(), held = Promise.withResolvers<unknown>();
    f.reply((_id, method) =>
      method === "tasks.createSession" ? held.promise : Promise.resolve(null)
    );
    const creating = rejected
      ? f.navigation.dispatchCreate({
        kind: "project",
        sidecarId: "local",
        directory: "/p",
      })
      : f.navigation.create({ sidecarId: "local", directory: "/p" });
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    if (rejected) held.reject(new Error("old failure"));
    else {held.resolve({
        task: shellTask("task", ["tstv1-created"]),
        session: shellInfo("tstv1-created"),
      });}
    await creating;
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(f.navigation.state.error, "");
    assertEquals(f.calls.filter((c) => c[0] === "open").length, 1);
    f.stop();
  });
}
Deno.test("shell navigation create-in-task submits only the captured task placement", async () => {
  const f = fixture(), held = Promise.withResolvers<unknown>();
  f.reply((_id, method) =>
    method === "tasks.createSession" ? held.promise : Promise.resolve(null)
  );
  const creating = f.navigation.dispatchCreate({
    kind: "task",
    sidecarId: "remote",
    directory: "/remote",
    taskID: "task",
  });
  f.resources.taskActions = () => {
    throw new Error("must use captured actions");
  };
  held.resolve({
    task: shellTask("task", ["tstv1-created"], "/remote"),
    session: shellInfo("tstv1-created", "/remote"),
  });
  await creating;
  assertEquals(f.calls[0], ["remote", "tasks.createSession", {
    taskID: "task",
  }]);
  assert(!f.calls.some((call) => call[1] === "tasks.addSession"));
  assertEquals(f.location.hash, "#/remote/tstv1-created");
  f.stop();
});
Deno.test("shell navigation create uses the accepted project and does not follow after opening settings", async () => {
  const f = fixture(), held = Promise.withResolvers<unknown>();
  await settled();
  f.entries("local", []);
  f.session.state.info = undefined;
  f.reply((_id, method) =>
    method === "tasks.createSession" ? held.promise : Promise.resolve(null)
  );
  f.calls.length = 0;
  assertEquals(f.navigation.available(), true);
  const creating = f.navigation.create();
  f.navigation.showSettings();
  held.resolve({
    task: shellTask("task", ["tstv1-created"]),
    session: shellInfo("tstv1-created", "/p"),
  });
  await creating;
  assertEquals(f.calls, [["local", "tasks.createSession", {
    directory: "/p",
  }]]);
  f.navigation.closeSettings();
  assertEquals(f.navigation.state.settings, false);
  f.servers.update((s) => {
    s.list[0].status = "reconnecting";
  });
  assertEquals(
    f.navigation.available({ sidecarId: "local", directory: "/p" }),
    false,
  );
  f.stop();
});
Deno.test("shell navigation first-view and finish seen rules observe readiness, presence and deselection", async () => {
  const f = fixture(),
    selected = { sidecarId: "local", sessionID: "tstv1-selected" };
  await settled();
  assertEquals(f.calls.filter((c) => c[1] === "layout.location"), [[
    "local",
    "layout.location",
    { ...selected, directory: "/p" },
  ]]);
  f.calls.length = 0;
  const view = {
    selected,
    directory: "/p",
    loading: false,
    settings: false,
    connected: true,
    finish: 1,
  };
  for (
    const invalid of [{ loading: true }, { settings: true }, {
      connected: false,
    }, { directory: undefined }]
  ) f.navigation.observeView({ ...view, ...invalid });
  assertEquals(f.calls, []);
  f.presence.focused = false;
  f.presence.visible = false;
  f.navigation.observeView(view);
  await settled();
  assertEquals(f.calls, [
    ["local", "projects.visit", { directory: "/p" }],
    [
      "local",
      "sessions.seen",
      { sessionID: "tstv1-selected", terminal: 1 },
    ],
  ]);
  f.resources.receive("local", {
    t: "prefs",
    prefs: {
      ...DEFAULT_PREFS,
      shellLayout: {
        ...DEFAULT_PREFS.shellLayout,
        projectLocations: [{ ...selected, directory: "/p" }],
      },
    },
  });
  f.calls.length = 0;
  f.navigation.observeView({ ...view, finish: 2 });
  f.presence.focused = true;
  f.navigation.observeView({ ...view, finish: 2 });
  assertEquals(f.calls, []);
  f.presence.visible = true;
  f.navigation.observeView({ ...view, finish: 2 });
  f.navigation.observeView({ ...view, finish: 2 });
  await settled();
  assertEquals(f.calls, [["local", "sessions.seen", {
    sessionID: "tstv1-selected",
    terminal: 2,
  }]]);
  f.calls.length = 0;
  f.navigation.observeView({ ...view, selected: undefined });
  f.navigation.observeView(view);
  await settled();
  assertEquals(f.calls.length, 2);
  f.stop();
});
for (const finishOrder of ["before open", "after open"] as const) {
  Deno.test(`seen acknowledges each displayed terminal once: finish ${finishOrder}`, async () => {
    const f = fixture();
    const view = {
      selected: { sidecarId: "local", sessionID: "tstv1-selected" },
      directory: "/p",
      loading: false,
      settings: false,
      connected: true,
      finish: finishOrder === "before open" ? 41 : 0,
    };
    try {
      f.navigation.observeView(view);
      await settled();
      for (const finish of [41, 41, 0, 41]) {
        f.navigation.observeView({ ...view, finish });
      }
      await settled();
      assertEquals(
        f.calls.filter((call) => call[1] === "sessions.seen"),
        (finishOrder === "before open" ? [41] : [0, 41]).map((terminal) => [
          "local",
          "sessions.seen",
          { sessionID: view.selected.sessionID, terminal },
        ]),
      );
    } finally {
      f.stop();
    }
  });
}
Deno.test("URL visits and same-session clicks acknowledge through the ready view", async () => {
  const f = fixture("");
  const selected = { sidecarId: "local", sessionID: "tstv1-selected" };
  const view = {
    selected,
    directory: "/p",
    loading: false,
    settings: false,
    connected: true,
    finish: 41,
  };
  try {
    const writes = () =>
      f.calls.filter((call) =>
        call[1] === "sessions.seen" || call[1] === "sessions.opened"
      );
    f.external("#/local/tstv1-selected");
    await settled();
    assertEquals(writes(), []);
    f.navigation.observeView(view);
    await settled();
    const seen = ["local", "sessions.seen", {
      sessionID: selected.sessionID,
      terminal: 41,
    }];
    assertEquals(writes(), [seen]);

    assert(f.navigation.navigate(selected));
    await settled();
    assertEquals(writes(), [seen]);
    f.navigation.observeView({ ...view, settings: true });
    f.navigation.observeView({ ...view, loading: true });
    await settled();
    assertEquals(writes(), [seen]);
    f.navigation.observeView(view);
    f.navigation.observeView(view);
    await settled();
    assertEquals(writes(), [seen, seen]);
  } finally {
    f.stop();
  }
});
Deno.test("opening a helper uses its accepted route without creating a task", async () => {
  const f = fixture();
  f.entries("local", [
    shellEntry("tstv1-selected"),
    shellEntry("tstv1-helper", "/p", "tstv1-selected"),
  ]);
  f.resources.inbox("local").state.inbox.tasks = [
    shellTask("existing", ["tstv1-selected"]),
  ];
  assertEquals(
    await f.navigation.openSessionInTask({
      sidecarId: "local",
      sessionID: "tstv1-helper",
    }),
    true,
  );
  assertEquals(
    await f.navigation.openSessionInTask({
      sidecarId: "local",
      sessionID: "tstv1-helper",
    }),
    true,
  );
  assertEquals(f.calls.some((c) => c[1] === "tasks.create"), false);
  const rpc = f.resources.sidecars.connection("local").rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) =>
    method === "tasks.destination" &&
      (params as { sessionID: string }).sessionID === "tstv1-missing"
      ? Promise.resolve(null as never)
      : call(method, params, options);
  assertEquals(
    await f.navigation.openSessionInTask({
      sidecarId: "local",
      sessionID: "tstv1-missing",
    }),
    false,
  );
  await settled();
  f.stop();
});

Deno.test("close session clears only its view and retains its task membership and backend metadata", async () => {
  const f = fixture();
  try {
    const inbox = f.resources.inbox("local");
    const task = shellTask("task", [
      "tstv1-selected",
      "tstv1-unpublished",
      "tstv1-other",
    ]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "close-member",
      revision: 0,
      summaryRevision: 0,
      inbox: { ...inbox.state.inbox, tasks: [task] },
    });
    await settled();
    assert(
      await f.navigation.openSessionInTask({
        sidecarId: "local",
        sessionID: "tstv1-other",
      }),
    );
    assert(
      f.navigation.navigate({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      }),
    );
    await settled();
    const tabs = f.resources.tabs({ sidecarId: "local", directory: "/p" });
    tabs.observeSelection("tstv1-selected");
    f.calls.length = 0;
    await f.navigation.close({
      sidecarId: "local",
      sessionID: "tstv1-selected",
    });
    assertEquals(
      f.calls.filter((c) =>
        c[1] === "sessions.opened" &&
        !(c[2] as { opened: boolean }).opened
      ),
      [[
        "local",
        "sessions.opened",
        { opened: false, sessionID: "tstv1-selected" },
      ]],
    );
    assertEquals(f.calls.some((c) => c[1] === "tasks.removeSession"), false);
    assertEquals(inbox.state.inbox.tasks, [task]);
    assertEquals(f.location.hash, "#/local/tstv1-other");
    assertEquals(
      f.calls.some((c) =>
        c[1] === "tasks.destination" &&
        (c[2] as { sessionID: string }).sessionID === "tstv1-unpublished"
      ),
      false,
    );
    assertEquals(tabs.state.sessionID, "tstv1-other");
    assertEquals(
      f.navigation.state.history.at,
      2,
      "close replaces the released entry",
    );
    assert(f.resources.entry("local", "tstv1-selected"));
    assertEquals(f.calls.some((c) => c[1] === "session.delete"), false);
  } finally {
    f.stop();
  }
});

Deno.test("deleting the visible last session replaces it with a deliberate project page", async () => {
  const f = fixture();
  try {
    assert(
      await f.navigation.remove({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      }),
    );
    assertEquals(f.location.hash, "#project/local/%2Fp");
    assertEquals(f.navigation.state.history.at, 0);
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    assertEquals(f.navigation.state.history.back, {
      hash: "#project/local/%2Fp",
      page: true,
    });
  } finally {
    f.stop();
  }
});

Deno.test("deleted Close parks input only on the accepted current view release", async () => {
  const f = fixture();
  const id = "tstv1-selected", key = `local/${id}`;
  const requests = f.resources.sidecars.connection("local").attention;
  const entry = shellEntry(id);
  const target = { sidecarId: "local", sessionID: id };
  const text = "Retain exactly\n  the request input";
  try {
    await settled();
    requests.receive({
      op: "permission.upsert",
      request: {
        id: "p",
        sessionID: id,
        kind: "read",
        title: "Read",
        patterns: [],
        alwaysPatterns: [],
        options: standardPermissionOptions,
        detail: { kind: "generic", summary: "Read" },
        time: 1,
      },
    });
    requests.draft("permission", "p", text);
    const task = shellTask("task", [id]);
    const inbox = f.resources.inbox("local");
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "close-tombstone",
      revision: 0,
      summaryRevision: 0,
      inbox: { ...inbox.state.inbox, tasks: [task] },
    });
    f.guard.mark("permissions", true, text);
    f.consent(false);
    const pendingWrite = Promise.withResolvers<null>();
    f.reply((_sidecar, method, params) =>
      method === "sessions.opened" && !(params as { opened: boolean }).opened
        ? pendingWrite.promise
        : Promise.resolve(null)
    );
    const close = f.navigation.close();
    const failed = assertRejects(
      () => close,
      Error,
      "view release failed",
    );
    // D97: close releases the current view before the opened flag is saved.
    assertEquals(f.location.hash, "#project/local/%2Fp");
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    pendingWrite.reject(new Error("view release failed"));
    await failed;
    assertEquals(f.location.hash, "#/local/tstv1-other");
    assertEquals(requests.draft("permission", "p"), text);
    assertEquals(f.drafts.recoveries(key), []);

    f.entries("local", [
      { ...entry, deleted: { at: 3, how: "provider" } },
      shellEntry("tstv1-other"),
    ]);
    f.reply(() => Promise.resolve(null));
    await settled();
    assertEquals(f.session.state.selection?.sessionID, "tstv1-other");
    assertEquals(await f.navigation.close(target), true);
    assertEquals(requests.draft("permission", "p"), text);
    assertEquals(f.drafts.recoveries(key), []);
    assertEquals(f.location.hash, "#/local/tstv1-other");

    f.navigation.navigate(target);
    await settled();
    assertEquals(f.session.state.selection, {
      ...target,
      metadataOnly: true,
      taskMember: true,
    });
    assertEquals(await f.navigation.close(), true);
    assertEquals(f.location.hash, "#project/local/%2Fp");
    assertEquals(requests.draft("permission", "p"), undefined);
    assertEquals(f.drafts.recoveries(key).map(({ draft }) => draft.input), [
      text,
    ]);
    assertEquals(f.messages, []);
    assertEquals(inbox.state.inbox.tasks, [task]);
    assertEquals(
      f.calls.some((call) =>
        call[1] === "session.delete" ||
        call[1] === "tasks.removeSession"
      ),
      false,
    );
  } finally {
    f.stop();
  }
});

Deno.test("close keeps an unsent draft without asking, while delete cancel preserves session and draft", async () => {
  const f = fixture();
  try {
    await settled();
    const draft = { ...client.emptyDraft(), input: "Keep this draft" };
    f.drafts.writer("local/tstv1-selected")(draft);
    assertEquals(await f.navigation.close(), true);
    assertEquals(f.messages, []);
    assertEquals(f.drafts.get("local/tstv1-selected"), draft);
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-selected" });
    await settled();
    f.calls.length = 0;
    f.consent(false);
    assertEquals(
      await f.navigation.remove({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      }),
      false,
    );
    assertEquals(f.messages.length, 1);
    assertEquals(f.calls, []);
    assert(f.resources.entry("local", "tstv1-selected"));
    assertEquals(f.drafts.get("local/tstv1-selected"), draft);
    assertEquals(f.location.hash, "#/local/tstv1-selected");
  } finally {
    f.stop();
  }
});

Deno.test("delete confirmation drops only successfully deleted family drafts and failure preserves them", async () => {
  const f = fixture();
  try {
    f.entries("local", [
      shellEntry("tstv1-selected"),
      shellEntry("tstv1-helper", "/p", "tstv1-selected"),
      shellEntry("tstv1-other"),
    ]);
    const draft = {
      ...client.emptyDraft(),
      input: "Unsent",
      editor: { text: "Unsubmitted edit" },
    };
    f.drafts.writer("local/tstv1-selected")(draft);
    f.drafts.writer("local/tstv1-helper")(draft);
    f.drafts.writer("local/tstv1-other")(draft);
    f.reply((_id, method) =>
      method === "session.delete"
        ? Promise.reject(new Error("Delete failed"))
        : Promise.resolve(null)
    );
    let error: unknown;
    try {
      await f.navigation.remove({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      });
    } catch (cause) {
      error = cause;
    }
    assertEquals((error as Error).message, "Delete failed");
    assertEquals(f.drafts.get("local/tstv1-selected"), draft);
    assertEquals(f.drafts.get("local/tstv1-helper"), draft);
    assertEquals(f.location.hash, "#/local/tstv1-selected");
    f.reply((_id, method) => {
      if (method === "session.delete") {
        f.entries("local", [shellEntry("tstv1-other")]);
      }
      return Promise.resolve(null);
    });
    assertEquals(
      await f.navigation.remove({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      }),
      true,
    );
    assertEquals(f.resources.entry("local", "tstv1-selected"), undefined);
    assertEquals(f.resources.entry("local", "tstv1-helper"), undefined);
    assertEquals(f.drafts.get("local/tstv1-selected"), client.emptyDraft());
    assertEquals(f.drafts.get("local/tstv1-helper"), client.emptyDraft());
    assertEquals(f.drafts.get("local/tstv1-other"), draft);
    assertEquals(f.location.hash, "#project/local/%2Fp");
    assertEquals(f.messages.length, 2);
  } finally {
    f.stop();
  }
});

for (const change of ["edit", "new helper"]) {
  Deno.test(`session deletion keeps a draft changed during confirmation: ${change}`, async () => {
    const f = fixture(undefined, undefined, true, true, true);
    const root = shellEntry("tstv1-selected");
    const helper = shellEntry("tstv1-helper", "/p", root.id);
    const other = shellEntry("tstv1-other");
    const rootKey = client.sessionKey("local", root.id);
    const helperKey = client.sessionKey("local", helper.id);
    const write = (text: string) => ({ ...client.emptyDraft(), input: text });
    try {
      f.entries(
        "local",
        change === "edit" ? [root, helper, other] : [root, other],
      );
      await settled();
      f.drafts.writer(rootKey)(write("This draft triggers confirmation"));
      const held = Promise.withResolvers<boolean>();
      f.consent(held.promise);
      const removing = f.navigation.remove({
        sidecarId: "local",
        sessionID: root.id,
      });
      await settled();
      assertEquals(f.messages, [
        "Discard your unsent input for the sessions being deleted?",
      ]);
      if (change === "new helper") f.entries("local", [root, helper, other]);
      f.drafts.writer(helperKey)(write("Written after the question opened"));
      held.resolve(true);
      assertEquals(await removing, false);
      assertEquals(f.calls.some((call) => call[1] === "session.delete"), false);
      assertEquals(
        f.reports.at(-1)?.facts?.reason,
        "The unsent input or affected sessions changed. Review them and try again.",
      );
      assertEquals(
        f.drafts.current(helperKey).input,
        "Written after the question opened",
      );
    } finally {
      f.stop();
    }
  });
}

Deno.test("a draft written during native session deletion survives its completion", async () => {
  const f = fixture();
  const root = "tstv1-selected", key = client.sessionKey("local", root);
  const write = (text: string) => ({ ...client.emptyDraft(), input: text });
  try {
    await settled();
    f.drafts.writer(key)(write("Confirmed draft"));
    const held = Promise.withResolvers<null>();
    f.reply((_id, method) =>
      method === "session.delete" ? held.promise : Promise.resolve(null)
    );
    const removing = f.navigation.remove({
      sidecarId: "local",
      sessionID: root,
    });
    await settled();
    assertEquals(f.calls.some((call) => call[1] === "session.delete"), true);
    f.drafts.writer(key)(write("Written while native deletion was pending"));
    held.resolve(null);
    assertEquals(await removing, true);
    assertEquals(
      f.drafts.current(key).input,
      "Written while native deletion was pending",
    );
  } finally {
    f.stop();
  }
});

Deno.test("delete without a draft asks no extra question and cannot steal a later navigation", async () => {
  const f = fixture();
  try {
    const held = Promise.withResolvers<null>();
    f.reply((_id, method) =>
      method === "session.delete" ? held.promise : Promise.resolve(null)
    );
    const removing = f.navigation.remove({
      sidecarId: "local",
      sessionID: "tstv1-selected",
    });
    await settled();
    assertEquals(f.messages, []);
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    held.resolve(null);
    await removing;
    assertEquals(f.location.hash, "#/local/tstv1-other");
  } finally {
    f.stop();
  }
});

Deno.test("close helper returns to its immediate parent without removing inherited membership", async () => {
  const f = fixture("#/local/tstv1-selected/tstv1-helper");
  try {
    f.entries("local", [
      shellEntry("tstv1-selected"),
      shellEntry("tstv1-helper", "/p", "tstv1-selected"),
    ]);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "close-helper",
      revision: 0,
      summaryRevision: 0,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [shellTask("task", ["tstv1-selected"])],
      },
    });
    await settled();
    assert(
      await f.navigation.openSessionInTask({
        sidecarId: "local",
        sessionID: "tstv1-selected",
      }),
    );
    assert(
      f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-helper" }),
    );
    await settled();
    const tabs = f.resources.tabs({ sidecarId: "local", directory: "/p" });
    tabs.observeSelection("tstv1-helper");
    await f.navigation.close({ sidecarId: "local", sessionID: "tstv1-helper" });
    assertEquals(f.location.hash, "#/local/tstv1-selected");
    assertEquals(f.calls.some((c) => c[1] === "tasks.removeSession"), false);
    assertEquals(f.resources.inbox("local").state.inbox.tasks[0].sessions, [
      "tstv1-selected",
    ]);
    assertEquals(
      client.taskBreadcrumbs(
        shellTask("task", ["tstv1-selected"]),
        f.resources.projectEntries({ sidecarId: "local", directory: "/p" }),
      ).map((c) => c.id),
      ["tstv1-selected"],
    );
    assertEquals(tabs.state.sessionID, "tstv1-selected");
    await f.navigation.openChild("tstv1-helper");
    assertEquals(tabs.state.sessionID, "tstv1-helper");
  } finally {
    f.stop();
  }
});

for (const status of ["working", "blocked", "finished"] as const) {
  Deno.test(`close ${status} session confirms and retains its mandatory phantom until idle and seen`, async () => {
    const f = fixture();
    try {
      const entry = shellEntry("tstv1-selected");
      if (status === "working") entry.status = "busy";
      if (status === "blocked") entry.attention.permissions = 1;
      f.entries("local", [entry]);
      const inbox = f.resources.inbox("local").state.inbox;
      if (status === "finished") inbox.finishes["tstv1-selected"] = 10;
      inbox.supervision = {
        [entry.id]: {
          state: status === "blocked"
            ? "needsYou"
            : status === "finished"
            ? "finishedUnseen"
            : "working",
          terminal: status === "finished" ? 10 : 0,
        },
      };
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "fixture",
        revision: 0,
        inbox,
      });
      const tabs = f.resources.tabs({ sidecarId: "local", directory: "/p" });
      tabs.observeSelection("tstv1-selected");
      f.consent(false);
      assertEquals(await f.navigation.close(), false);
      assertEquals(f.location.hash, "#/local/tstv1-selected");
      assertEquals(tabs.state.sessionID, "tstv1-selected");
      assert(
        f.messages.at(-1)?.includes(
          "task will stay visible while it has known activity or an unseen finish",
        ),
      );
      f.consent(true);
      assertEquals(await f.navigation.close(), true);
      assertEquals(f.location.hash, "#project/local/%2Fp");
      assertEquals(
        tabs.tabs().map((tab) => [tab.id, tab.status, tab.kind]),
        [["discovered", status, "discovered"]],
      );
      entry.status = "idle";
      entry.attention.permissions = 0;
      f.entries("local", [entry]);
      inbox.seen["tstv1-selected"] = 11;
      inbox.supervision = { [entry.id]: { state: "none", terminal: 10 } };
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "fixture",
        revision: 0,
        inbox,
      });
      tabs.update(
        f.resources.tabSnapshot({ sidecarId: "local", directory: "/p" }),
      );
      assertEquals(tabs.discovered()?.status, "none");
    } finally {
      f.stop();
    }
  });
}

Deno.test("repeated view observations preserve canonical project identity without republishing the same selection", () => {
  const f = fixture();
  const view = {
    selected: { sidecarId: "local", sessionID: "tstv1-selected" },
    directory: "/p",
    loading: false,
    settings: false,
    connected: true,
    finish: 0,
  };
  f.navigation.observeView(view); // The first view also labels the history entry.
  let writes = 0;
  const original = f.navigation.state.project;
  const release = f.navigation.subscribe(() => {
    writes++;
  });
  try {
    assert(original);
    for (let i = 0; i < 10; i++) {
      f.navigation.observeView(view);
    }
    assertStrictEquals(f.navigation.state.project, original);
    assertEquals(writes, 0);
  } finally {
    release();
    f.stop();
  }
});

Deno.test("navigation observes project selection without replacing the canonical transcript scope hint", () => {
  const f = fixture();
  let hints = 0;
  f.resources.scope = () => {
    hints++;
  };
  try {
    f.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-selected" },
      directory: "/p",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
    });
    assertEquals(hints, 0);
  } finally {
    f.stop();
  }
});

Deno.test("a failed opened-flag write never restores the closed view or consumes its draft", async () => {
  const f = fixture();
  try {
    const key = client.sessionKey("local", "tstv1-selected");
    f.drafts.writer(key)({ ...client.emptyDraft(), input: "Unsent" });
    f.resources.inbox("local").state.inbox.tasks = [
      shellTask("task", ["tstv1-selected"]),
    ];
    const held = Promise.withResolvers<null>();
    f.reply((_sidecar, method, params) =>
      method === "sessions.opened" && !(params as { opened: boolean }).opened
        ? held.promise
        : Promise.resolve(null)
    );
    const closing = f.navigation.close();
    const failure = assertRejects(
      () => closing,
      Error,
      "Opened flag not saved",
    );
    assertEquals(f.location.hash, "#project/local/%2Fp");
    f.navigation.navigate({ sidecarId: "local", sessionID: "tstv1-other" });
    held.reject(new Error("Opened flag not saved"));
    await failure;
    assertEquals(f.location.hash, "#/local/tstv1-other");
    assertEquals(f.drafts.current(key).input, "Unsent");
    assertEquals(f.messages, []);
  } finally {
    f.stop();
  }
});

Deno.test("one-hop navigation.default with taskDestination admits project switch without calling tasks.destination", async () => {
  const f = fixture();
  const task = shellTask("t-target", ["tstv1-target"], "/target");
  const row = shellEntry("tstv1-target", "/target");
  const hierarchy = projectSessionHierarchy([row], [task]).get(row.id)!;
  const destination: TaskDestination = {
    directory: "/target",
    hierarchy,
    task,
  };
  f.resources.projectSession = () =>
    Promise.resolve({ destination: row.id, taskDestination: destination });
  try {
    f.navigation.openProject({ sidecarId: "local", directory: "/target" });
    await settled();
    await settled();
    assertEquals(f.session.state.selection?.sessionID, row.id);
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
    assertEquals(
      f.calls.filter((call) => call[1] === "tasks.destination").length,
      0,
      "one-hop navigation.default must skip redundant tasks.destination RPC",
    );
  } finally {
    f.stop();
  }
});

Deno.test("clicking a project with cached LocalCache preview paints immediately before navigation.default resolves and reconciles cleanly", async () => {
  const f = fixture();
  const cachedTask = shellTask("t-cached", ["tstv1-cached"], "/target");
  const cachedRow = shellEntry("tstv1-cached", "/target");
  const cachedHierarchy = projectSessionHierarchy([cachedRow], [cachedTask])
    .get(cachedRow.id)!;
  const liveTask = shellTask("t-live", ["tstv1-live"], "/target");
  const liveRow = shellEntry("tstv1-live", "/target");
  const liveHierarchy = projectSessionHierarchy([liveRow], [liveTask]).get(
    liveRow.id,
  )!;

  f.resources.cachedProjectPreview = (project) =>
    project.directory === "/target"
      ? {
        selection: { sidecarId: "local", sessionID: cachedRow.id },
        destination: {
          directory: "/target",
          hierarchy: cachedHierarchy,
          task: cachedTask,
        },
      }
      : undefined;

  const pendingDefault = Promise.withResolvers<
    { destination: string | null; taskDestination?: TaskDestination }
  >();
  f.resources.projectSession = () => pendingDefault.promise;
  try {
    f.navigation.openProject({ sidecarId: "local", directory: "/target" });
    // Before navigation.default resolves, the cached task + session are already painted.
    assertEquals(f.session.state.selection?.sessionID, cachedRow.id);
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
    assertEquals(f.navigation.state.destinationLoad, undefined);

    // Live navigation.default resolves with the authoritative destination in one hop.
    pendingDefault.resolve({
      destination: liveRow.id,
      taskDestination: {
        directory: "/target",
        hierarchy: liveHierarchy,
        task: liveTask,
      },
    });
    await settled();
    await settled();
    assertEquals(f.session.state.selection?.sessionID, liveRow.id);
    assertEquals(
      f.calls.filter((call) => call[1] === "tasks.destination").length,
      0,
    );
  } finally {
    f.stop();
  }
});

Deno.test("2.314 needsSeenAcknowledgement enforces authoritative unseen, in-flight deduplication, and legacy fallback", () => {
  const token = { key: "local/s", finish: 200, runID: "r1" };
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 200,
      runID: "r1",
      unseen: true,
      viewedFinish: 200,
      viewedRun: "r1",
    }),
    true,
  );
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 200,
      runID: "r1",
      unseen: true,
      viewedFinish: 0,
      acknowledging: token,
    }),
    false,
  );
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 200,
      unseen: false,
      viewedFinish: 0,
    }),
    false,
  );
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 0,
      unseen: true,
      viewedFinish: 0,
    }),
    false,
  );
  // Legacy fixtures omitting unseen fall back to viewedFinish/viewedRun.
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 200,
      viewedFinish: 200,
    }),
    false,
  );
  assertEquals(
    client.needsSeenAcknowledgement({
      key: "local/s",
      finish: 201,
      viewedFinish: 200,
    }),
    true,
  );
});

Deno.test("2.314 seen acknowledgement retries after failed or unsettled sessions.seen while authoritative unseen persists", async () => {
  const f = fixture();
  const selected = { sidecarId: "local", sessionID: "tstv1-selected" };
  const baseView = {
    selected,
    directory: "/p",
    loading: false,
    settings: false,
    connected: true,
    finish: 100,
  };
  let seenAttempts = 0;
  f.reply((_sidecar, method, params) => {
    if (
      method === "sessions.seen" &&
      (params as { terminal: number }).terminal === 200
    ) {
      seenAttempts++;
      if (seenAttempts === 1) {
        return Promise.reject(new Error("transient reconnect drop"));
      }
    }
    return Promise.resolve(null);
  });
  try {
    f.navigation.observeView({ ...baseView, unseen: false });
    await settled();
    f.calls.length = 0;

    // First attempt for terminal 200 fails while authoritative unseen is true;
    // an immediate duplicate while in flight is deduplicated.
    f.navigation.observeView({ ...baseView, finish: 200, unseen: true });
    f.navigation.observeView({ ...baseView, finish: 200, unseen: true });
    await settled();
    assertEquals(seenAttempts, 1);

    // While authoritative unseen stays true, a subsequent observation retries.
    f.navigation.observeView({ ...baseView, finish: 200, unseen: true });
    await settled();
    assertEquals(seenAttempts, 2);
    assertEquals(
      f.calls.filter((call) => call[1] === "sessions.seen"),
      [
        ["local", "sessions.seen", {
          sessionID: "tstv1-selected",
          terminal: 200,
        }],
        ["local", "sessions.seen", {
          sessionID: "tstv1-selected",
          terminal: 200,
        }],
      ],
    );

    // Once the server clears unseen, no further acknowledgement fires.
    f.calls.length = 0;
    f.navigation.observeView({ ...baseView, finish: 200, unseen: false });
    await settled();
    assertEquals(f.calls.filter((call) => call[1] === "sessions.seen"), []);
  } finally {
    f.stop();
  }
});

Deno.test("2.314 seen acknowledgement falls back to indexed directory during cached transcript paint", async () => {
  const f = fixture();
  const selected = { sidecarId: "local", sessionID: "tstv1-selected" };
  try {
    await settled();
    f.calls.length = 0;
    f.navigation.observeView({
      selected,
      directory: undefined,
      loading: false,
      settings: false,
      connected: true,
      finish: 50,
      unseen: true,
    });
    await settled();
    assertEquals(
      f.calls.filter((call) => call[1] === "sessions.seen"),
      [["local", "sessions.seen", {
        sessionID: "tstv1-selected",
        terminal: 50,
      }]],
    );
  } finally {
    f.stop();
  }
});

Deno.test("2.320 previewRemembered and cachedProjectPreview switch-back clear destinationLoad immediately while navigation.default is in flight", async () => {
  const f = fixture("");
  const projectA = { sidecarId: "local", directory: "/alpha" };
  const projectB = { sidecarId: "local", directory: "/beta" };
  const taskA = shellTask("t-a", ["tstv1-a"], "/alpha");
  const rowA = {
    ...shellEntry("tstv1-a", "/alpha"),
    hierarchy: projectSessionHierarchy(
      [shellEntry("tstv1-a", "/alpha")],
      [taskA],
    ).get("tstv1-a")!,
  };
  const pendingDefaultA1 = Promise.withResolvers<
    { destination: string | null; taskDestination?: TaskDestination }
  >();
  const pendingDefaultA2 = Promise.withResolvers<
    { destination: string | null; taskDestination?: TaskDestination }
  >();
  try {
    // 1. previewRemembered hit clears destinationLoad immediately.
    f.resources.receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [{
            sidecarId: "local",
            directory: "/alpha",
            sessionID: rowA.id,
          }],
        },
      },
    });
    f.resources.scope(projectA);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      epoch: f.resources.sidecars.connection("local").viewEpoch,
      generation: "g-preview-1",
      revision: 1,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [taskA],
        entities: {
          [entityKey("session", rowA.id)]: {
            kind: "session",
            id: rowA.id,
            state: "none",
            previous: "none",
            counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
            opened: true,
            openedAt: 1,
          },
        },
      },
    });
    f.entries("local", [rowA]);
    f.resources.projectSession = () => pendingDefaultA1.promise;

    f.navigation.openProject(projectA);
    assertEquals(f.session.state.selection?.sessionID, rowA.id);
    assertEquals(f.navigation.state.destinationLoad, undefined);
    assertEquals(f.navigation.destinationLoad(), undefined);

    // If navigation.default later rejects, Retry hero still surfaces cleanly.
    pendingDefaultA1.reject(new Error("default failed"));
    await settled();
    assertEquals(f.navigation.destinationLoad()?.phase, "unavailable");

    // 2. Switch-back B -> A after A's entry is retired from index and state.inbox.tasks moved to B:
    // cachedProjectPreview succeeds from retained projectTasks and clears destinationLoad immediately.
    const rowB = shellEntry("tstv1-b", "/beta");
    const taskB = shellTask("t-b", [rowB.id], "/beta");
    f.resources.projectSession = () =>
      Promise.resolve({
        destination: rowB.id,
        taskDestination: {
          directory: "/beta",
          hierarchy: projectSessionHierarchy([rowB], [taskB]).get(rowB.id)!,
          task: taskB,
        },
      });
    f.navigation.openProject(projectB);
    await settled();
    f.resources.scope(projectB);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      epoch: f.resources.sidecars.connection("local").viewEpoch,
      generation: "g-preview-1",
      revision: 2,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [taskB],
      },
    });
    f.entries("local", [rowB]);
    f.resources.projectSession = () => pendingDefaultA2.promise;

    f.navigation.openProject(projectA);
    assertEquals(f.session.state.selection?.sessionID, rowA.id);
    assertEquals(f.navigation.state.destinationLoad, undefined);
    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.navigation.pane().session?.sessionID, rowA.id);

    pendingDefaultA2.resolve({
      destination: rowA.id,
      taskDestination: {
        directory: "/alpha",
        hierarchy: rowA.hierarchy,
        task: taskA,
      },
    });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, rowA.id);
    assertEquals(f.navigation.destinationLoad(), undefined);
  } finally {
    f.stop();
  }
});

for (const outcome of ["task", "absent"] as const) {
  Deno.test(`an unindexed session shows as soon as its own record arrives: ${outcome}`, async () => {
    const f = fixture();
    await settled();
    const row = shellEntry("tstv1-unindexed", "/p");
    const task = shellTask("main", [row.id]);
    const target = { sidecarId: "local", sessionID: row.id };
    const held = Promise.withResolvers<TaskDestination | null>();
    const rpc = f.resources.sidecars.connection("local").rpc;
    const call = rpc.call.bind(rpc);
    rpc.call = (method, params, options) =>
      method === "tasks.destination"
        ? held.promise as never
        : call(method, params, options);
    const deliver = (title: string) =>
      f.resources.receive("local", {
        t: "load.chunk",
        data: {
          kind: "session-metadata",
          session: {
            id: row.id,
            directory: row.directory,
            projectID: "p",
            title,
            archived: false,
            time: { created: 1, updated: 1 },
          },
        },
      } as unknown as ServerFrame);
    try {
      const opened = f.navigation.viewSession(target);
      assertEquals(f.navigation.pane().session, undefined);
      assertEquals(f.navigation.state.destinationLoad?.title, row.id);
      deliver("Its own title");
      assertEquals(f.navigation.pane().session?.sessionID, row.id);
      assertEquals(f.navigation.state.destinationLoad, undefined);
      // Its folder is known. Its task is not, so none is claimed.
      assertEquals(f.navigation.taskNavigation.follow(), {
        sidecarId: "local",
        directory: row.directory,
        kind: "project",
        member: row.id,
      });
      // Later records do not publish the same place again.
      f.calls.length = 0;
      deliver("Renamed");
      assertEquals(f.calls.filter(([kind]) => kind === "open"), []);
      if (outcome === "task") {
        held.resolve({
          directory: row.directory,
          hierarchy: projectSessionHierarchy([row], [task]).get(row.id)!,
          task,
        });
        assertEquals(await opened, true);
        assertEquals(f.navigation.pane().session?.sessionID, row.id);
        assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
      } else {
        held.reject(new Error("Unknown session"));
        assertEquals(await opened, false);
        assertEquals(f.navigation.pane().session, undefined);
        assertEquals(f.navigation.destinationLoad(), {
          title: "Renamed",
          phase: "unavailable",
        });
      }
    } finally {
      held.resolve(null);
      f.stop();
    }
  });
}

Deno.test("a cached project refines a session placed by its own record", async () => {
  const f = fixture();
  await settled();
  const row = shellEntry("tstv1-unindexed", "/p");
  const task = shellTask("main", [row.id]);
  const target = { sidecarId: "local", sessionID: row.id };
  const rpc = f.resources.sidecars.connection("local").rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) =>
    method === "tasks.destination"
      ? new Promise(() => {}) as never
      : call(method, params, options);
  const deliver = (title: string) =>
    f.resources.receive("local", {
      t: "load.chunk",
      data: {
        kind: "session-metadata",
        session: { id: row.id, directory: row.directory, title },
      },
    } as unknown as ServerFrame);
  try {
    void f.navigation.viewSession(target);
    deliver("One");
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "project");
    f.resources.cachedSessionPreview = (selection) => ({
      selection,
      destination: {
        directory: row.directory,
        hierarchy: projectSessionHierarchy([row], [task]).get(row.id)!,
        task,
      },
    });
    deliver("Two");
    assertEquals(f.navigation.taskNavigation.follow()?.kind, "task");
    assertEquals(f.navigation.pane().session?.sessionID, row.id);
  } finally {
    f.stop();
  }
});

Deno.test("a session known to be deleted is placed without reading it", async () => {
  const f = fixture();
  await settled();
  const row = shellEntry("tstv1-gone", "/p");
  const rpc = f.resources.sidecars.connection("local").rpc;
  const call = rpc.call.bind(rpc);
  rpc.call = (method, params, options) =>
    method === "tasks.destination"
      ? new Promise(() => {}) as never
      : call(method, params, options);
  try {
    f.entries("local", [{ ...row, deleted: { at: 3, how: "provider" } }]);
    // A later view of the server no longer includes it.
    f.entries("local", []);
    void f.navigation.viewSession({ sidecarId: "local", sessionID: row.id });
    assertEquals(f.navigation.pane().session, {
      sidecarId: "local",
      sessionID: row.id,
      metadataOnly: true,
    });
  } finally {
    f.stop();
  }
});

Deno.test("amber-lamp openAttention falls back to drafted real session when server returns no urgent destination", async () => {
  const f = fixture();
  await settled();
  const drafted = shellEntry("tstv1-drafted", "/p");
  f.entries("local", [drafted]);
  f.resources.draftSessionForProject = () => drafted.id;
  f.resources.draftSessionsForProject = () => [drafted.id];
  const calls: Array<[string | undefined, boolean | undefined]> = [];
  f.resources.projectSession = (_project, preferred, attention) => {
    calls.push([preferred, attention]);
    return Promise.resolve({ destination: null });
  };
  try {
    f.navigation.openAttention({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(calls, [[drafted.id, true]]);
    assertEquals(f.session.state.selection?.sessionID, drafted.id);
  } finally {
    f.stop();
  }
});

Deno.test("amber-lamp openAttention focuses pending client-side draft tab without invalid native session navigation", async () => {
  const f = fixture();
  await settled();
  const other = shellEntry("tstv1-other", "/other");
  f.entries("local", [other]);
  const pending = f.navigation.openDraft({
    kind: "project",
    sidecarId: "local",
    directory: "/p",
  });
  const draftKey = client.sessionKey("local", pending.id);
  f.drafts.writer(draftKey)({ ...client.emptyDraft(), input: "unsent draft" });
  f.navigation.navigate({ sidecarId: "local", sessionID: other.id });
  await settled();
  assertEquals(f.session.state.selection?.sessionID, other.id);

  // Even if a caller/mock returned the pending draft ID from draftSessionForProject,
  // shell navigation must never pass it as preferred or navigate to it as a native session.
  f.resources.draftSessionForProject = () => pending.id;
  f.resources.draftSessionsForProject = () => [pending.id];
  const preferredSeen: Array<string | undefined> = [];
  f.resources.projectSession = (_project, preferred) => {
    preferredSeen.push(preferred);
    return Promise.resolve({ destination: null });
  };
  try {
    f.navigation.openAttention({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(preferredSeen.includes(pending.id), false);
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.navigation.pane().waiting?.id, pending.id);
    assertEquals(f.navigation.state.project?.directory, "/p");
  } finally {
    f.stop();
  }
});

Deno.test("amber-lamp openAttention lets server-side urgent destination win over unsent draft fallback", async () => {
  const f = fixture();
  await settled();
  const drafted = shellEntry("tstv1-drafted", "/p");
  const urgent = shellEntry("tstv1-urgent", "/p");
  f.entries("local", [drafted, urgent]);
  f.resources.draftSessionForProject = () => drafted.id;
  f.resources.draftSessionsForProject = () => [drafted.id];
  f.resources.projectSession = () =>
    Promise.resolve({ destination: urgent.id });
  try {
    f.navigation.openAttention({ sidecarId: "local", directory: "/p" });
    await settled();
    assertEquals(f.session.state.selection?.sessionID, urgent.id);
  } finally {
    f.stop();
  }
});
