// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  archiveEntityID,
  entityKey,
  type EntityState,
  type InboxSnapshot,
  type IndexMetadata,
  type ProjectSummary,
  taskEntityID,
  type TaskRecord,
} from "@otk/protocol";
import {
  applyUnsentDraftOverlay,
  computeUnsentDraftOverlay,
  createDraftLocationStore,
  createDrafts,
  createEntityStateStore,
  createReload,
  createTabs,
  createTaskNavigation,
  dependencyLabel,
  diffOverlayKeys,
  type Draft,
  draftHasUnsentContent,
  emptyDraft,
  entityLabel,
  helperPreview,
  inboxProjects,
  projectDraftStripTab,
  resolveDraftAttentionDestination,
  resolveDraftSessionLocation,
  sessionKey,
  taskBreadcrumbs,
} from "../mod.ts";
import { createProjectProjection } from "../project-projection.ts";
import { fixtureEntries } from "./supervision-fixture.ts";

const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };

function baseEntity(
  kind: EntityState["kind"],
  id: string,
  state: EntityState["state"] = "none",
  extra: Partial<EntityState> = {},
): EntityState {
  return {
    kind,
    id,
    state,
    previous: "none",
    counts: { ...counts },
    ...extra,
  };
}

function makeEntry(
  id: string,
  directory = "/p",
  extra: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    directory,
    projectID: "repo",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 2,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}

function emptyInbox(): InboxSnapshot {
  return {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
  };
}

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

Deno.test("draftHasUnsentContent accepts non-whitespace text or chips and ignores whitespace or selection-only drafts", () => {
  const chip = {
    id: "c1",
    label: "file.txt",
    part: {
      kind: "file" as const,
      source: "upload" as const,
      name: "file.txt",
      mime: "text/plain",
      dataBase64: "YQ==",
    },
  };
  assertEquals(draftHasUnsentContent(emptyDraft()), false);
  assertEquals(
    draftHasUnsentContent({ ...emptyDraft(), input: "  \t\n  " }),
    false,
  );
  assertEquals(
    draftHasUnsentContent({
      ...emptyDraft(),
      agent: "build",
      model: { provider: "p", model: "m" },
      variant: "high",
      slot: "adapter-a",
    }),
    false,
  );
  assertEquals(
    draftHasUnsentContent({ ...emptyDraft(), editor: { text: "  \n" } }),
    false,
  );
  assertEquals(
    draftHasUnsentContent({ ...emptyDraft(), input: "hello" }),
    true,
  );
  assertEquals(
    draftHasUnsentContent({ ...emptyDraft(), chips: [chip] }),
    true,
  );
  assertEquals(
    draftHasUnsentContent({ ...emptyDraft(), editor: { text: "draft" } }),
    true,
  );
  assertEquals(
    draftHasUnsentContent({
      ...emptyDraft(),
      editor: { text: " ", chips: [chip] },
    }),
    true,
  );
});

Deno.test("drafts.unsentKeys scans both PromptRecords and standalone values and excludes sending/orphans/whitespace", () => {
  const saved: unknown[] = [];
  const drafts = createDrafts(undefined, {
    scope: {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      remove: () => Promise.resolve(),
      sweep: () => Promise.resolve(),
    },
    unavailable: () => {},
    savePrompts: (records) => {
      saved.push(records);
    },
  });
  const kA = sessionKey("local", "s-a");
  const kB = sessionKey("local", "s-b");
  const kRemote = sessionKey("remote", "s-r");

  drafts.writer(kA)((d) => ({ ...d, input: "   \n" }));
  assertEquals(drafts.unsentKeys("local"), []);

  drafts.writer(kA)((d) => ({ ...d, input: "unsent text" }));
  drafts.writer(kRemote)((d) => ({ ...d, input: "remote draft" }));
  assertEquals(drafts.unsentKeys("local"), [kA]);
  assertEquals(drafts.unsentKeys("remote"), [kRemote]);
  assertEquals(drafts.unsentKeys().sort(), [kA, kRemote].sort());

  // Moving a draft into sending removes it from unsentKeys immediately.
  const promptID = drafts.prompts!.draft(kA)!.messageID;
  drafts.prompts!.send(promptID);
  assertEquals(drafts.unsentKeys("local"), []);

  // Recalling / parking as orphan: orphan is excluded.
  drafts.writer(kB)((d) => ({ ...d, input: "orphan candidate" }));
  assertEquals(drafts.unsentKeys("local"), [kB]);
  drafts.prompts!.parkOrphan(drafts.prompts!.draft(kB)!, "deleted");
  assertEquals(drafts.unsentKeys("local"), []);

  // Standalone drafts (without prompts) also report unsentKeys accurately.
  const standalone = createDrafts();
  standalone.writer(kA)((d) => ({ ...d, input: "standalone" }));
  assertEquals(standalone.unsentKeys("local"), [kA]);
  standalone.drop(kA);
  assertEquals(standalone.unsentKeys("local"), []);
});

Deno.test("applyUnsentDraftOverlay respects ROLLUP_PRIORITY and preserves terminal dependencies separately", () => {
  assertEquals(
    applyUnsentDraftOverlay(undefined, "session", "s1", 0),
    undefined,
  );

  const synthetic = applyUnsentDraftOverlay(undefined, "session", "s1", 1);
  assertEquals(synthetic, {
    kind: "session",
    id: "s1",
    state: "dependencies",
    previous: "none",
    counts,
    unsentDrafts: 1,
  });

  const withTerminal = applyUnsentDraftOverlay(
    baseEntity("project", "/p", "dependencies", { dependencies: 2 }),
    "project",
    "/p",
    3,
  );
  assertEquals(withTerminal?.state, "dependencies");
  assertEquals(withTerminal?.dependencies, 2);
  assertEquals(withTerminal?.unsentDrafts, 3);

  for (const higher of ["blocked", "finished", "working"] as const) {
    const merged = applyUnsentDraftOverlay(
      baseEntity("session", "s1", higher),
      "session",
      "s1",
      1,
    );
    assertEquals(merged?.state, higher);
    assertEquals(merged?.unsentDrafts, 1);
  }
});

Deno.test("dependencyLabel and entityLabel format terminal, draft, and combined amber descriptions honestly", () => {
  assertEquals(dependencyLabel(1, 0, true), "Running in terminal (1)");
  assertEquals(dependencyLabel(2, 0, false), "Running in terminal");
  assertEquals(dependencyLabel(0, 1, true), "Unsent draft");
  assertEquals(dependencyLabel(0, 3, true), "Unsent drafts (3)");
  assertEquals(dependencyLabel(0, 3, false), "Unsent draft");
  assertEquals(
    dependencyLabel(1, 1, true),
    "Running in terminal (1), Unsent draft",
  );
  assertEquals(
    dependencyLabel(2, 3, true),
    "Running in terminal (2), Unsent drafts (3)",
  );
  assertEquals(
    dependencyLabel(2, 3, false),
    "Running in terminal, Unsent draft",
  );
  assertEquals(dependencyLabel(0, 0, true), "Running in terminal (0)");
  assertEquals(dependencyLabel(0, 0, false), "Running in terminal");

  const key = entityKey("project", "/p");
  const store = createEntityStateStore({
    read: () => ({
      [key]: baseEntity("project", "/p", "none"),
    }),
    overlay: () => new Map([[key, 2]]),
  });
  assertEquals(entityLabel(store, key, false), "Unsent draft");
  assertEquals(entityLabel(store, key, true), "Unsent drafts (2)");
  store.stale(true);
  assertEquals(entityLabel(store, key, true), "No known activity");
  store.stop();
});

Deno.test("resolveDraftSessionLocation handles pending drafts, assigned/unassigned hierarchy, fallbacks, and archives", () => {
  const archivedSummary: ProjectSummary = {
    directory: "/archived",
    archived: true,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    status: "none",
    unseenCount: 0,
    authority: "current",
  };
  const pendingResolved = resolveDraftSessionLocation({
    sessionID: "pending-1",
    pending: {
      id: "pending-1",
      sidecarId: "local",
      directory: "/p",
      kind: "task",
      taskID: "t1",
      phase: "draft",
    },
    resolveDirectory: (d) => d,
    projectProgram: () => "prog-1",
  });
  assertEquals(pendingResolved?.projectDirectory, "/p");
  assertEquals(
    pendingResolved?.keys.sort(),
    [
      entityKey("checkout", "/p"),
      entityKey("global", "global"),
      entityKey("program", "prog-1"),
      entityKey("project", "/p"),
      entityKey("session", "pending-1"),
      entityKey("task", taskEntityID("task", "t1")),
    ].sort(),
  );

  // Non-draft pending phase is excluded.
  assertEquals(
    resolveDraftSessionLocation({
      sessionID: "pending-1",
      pending: {
        id: "pending-1",
        sidecarId: "local",
        directory: "/p",
        kind: "task",
        taskID: "t1",
        phase: "creating",
      },
      resolveDirectory: (d) => d,
    }),
    undefined,
  );

  // Deleted real session is excluded.
  assertEquals(
    resolveDraftSessionLocation({
      sessionID: "s-del",
      entry: { directory: "/p", deleted: true },
      resolveDirectory: (d) => d,
    }),
    undefined,
  );

  // Archived project with remembered hint (unleased after reload).
  const rememberedResolved = resolveDraftSessionLocation({
    sessionID: "s-arch",
    summaries: { "/archived": archivedSummary },
    resolveDirectory: (d) => d,
    remembered: {
      directory: "/archived",
      projectDirectory: "/archived",
      unassigned: true,
      rootID: "s-arch",
    },
  });
  assertEquals(
    rememberedResolved?.keys.includes(
      entityKey("archive", archiveEntityID(archivedSummary)),
    ),
    true,
  );
  assertEquals(
    rememberedResolved?.keys.includes(
      entityKey("task", taskEntityID("discovered", "/archived")),
    ),
    true,
  );
  assertEquals(
    rememberedResolved?.keys.includes(
      entityKey("task", taskEntityID("session", "s-arch")),
    ),
    true,
  );
});

Deno.test("computeUnsentDraftOverlay deduplicates per session, aggregates counts, remembers locations, and diffOverlayKeys suppresses keystroke churn", () => {
  const remembered = new Map<
    string,
    ReturnType<typeof createDraftLocationStore> extends
      { get(k: string): infer V } ? NonNullable<V> : never
  >();
  const tasks: TaskRecord[] = [{
    id: "t1",
    directory: "/p",
    name: "Task 1",
    order: 0,
    sessions: ["s1", "s2"],
  }];
  const overlay1 = computeUnsentDraftOverlay({
    sidecarId: "local",
    unsentKeys: [
      sessionKey("local", "s1"),
      sessionKey("local", "s1"), // duplicate input ignored
      sessionKey("local", "s2"),
      sessionKey("other", "s3"), // other sidecar ignored
    ],
    entry: (id) => ({
      directory: "/p",
      projectID: "repo",
      ...(id === "s1" ? {} : {}),
    }),
    tasks,
    resolveDirectory: (d) => d,
    projectProgram: () => "prog-a",
    rememberLocation: (key, loc) => remembered.set(key, loc),
  });

  assertEquals(overlay1.counts.get(entityKey("session", "s1")), 1);
  assertEquals(overlay1.counts.get(entityKey("session", "s2")), 1);
  assertEquals(
    overlay1.counts.get(entityKey("task", taskEntityID("task", "t1"))),
    2,
  );
  assertEquals(overlay1.counts.get(entityKey("project", "/p")), 2);
  assertEquals(overlay1.counts.get(entityKey("program", "prog-a")), 2);
  assertEquals(overlay1.counts.get(entityKey("global", "global")), 2);
  assertEquals(overlay1.byProject.get("/p"), ["s1", "s2"]);
  assertEquals(remembered.get(sessionKey("local", "s1"))?.taskID, "t1");

  // Recomputing with identical unsent keys (e.g. another keystroke) produces empty diff.
  const overlay2 = computeUnsentDraftOverlay({
    sidecarId: "local",
    unsentKeys: [sessionKey("local", "s1"), sessionKey("local", "s2")],
    entry: () => ({ directory: "/p", projectID: "repo" }),
    tasks,
    resolveDirectory: (d) => d,
    projectProgram: () => "prog-a",
  });
  assertEquals(diffOverlayKeys(overlay1.counts, overlay2.counts), []);

  // Clearing s2 changes only affected keys.
  const overlay3 = computeUnsentDraftOverlay({
    sidecarId: "local",
    unsentKeys: [sessionKey("local", "s1")],
    entry: () => ({ directory: "/p", projectID: "repo" }),
    tasks,
    resolveDirectory: (d) => d,
    projectProgram: () => "prog-a",
  });
  assertEquals(
    diffOverlayKeys(overlay2.counts, overlay3.counts).sort(),
    [
      entityKey("checkout", "/p"),
      entityKey("global", "global"),
      entityKey("program", "prog-a"),
      entityKey("project", "/p"),
      entityKey("session", "s2"),
      entityKey("task", taskEntityID("task", "t1")),
    ].sort(),
  );
});

Deno.test("createDraftLocationStore filters snapshots by activeKeys, supports rehome/delete, and restores via reload", () => {
  const storage = memoryStorage();
  const active = new Set<string>(["local/s1"]);
  const store1 = createDraftLocationStore({
    activeKeys: () => [...active],
  });
  store1.set("local/s1", {
    directory: "/p1",
    projectDirectory: "/p1",
    taskID: "t1",
  });
  store1.set("local/stale", { directory: "/p2", projectDirectory: "/p2" });

  assertEquals(store1.rehome("local/s1", "local/s1-moved"), true);
  assertEquals(store1.get("local/s1"), undefined);
  assertEquals(store1.get("local/s1-moved")?.taskID, "t1");
  assertEquals(store1.rehome("local/s1-moved", "local/s1"), true);

  const reload1 = createReload({
    storage,
    navigate: () => {},
    owners: { "draft-locations": store1 },
  });
  reload1.checkpoint();

  let restoredCount = 0;
  const store2 = createDraftLocationStore({
    onRestore: () => {
      restoredCount++;
    },
  });
  createReload({
    storage,
    navigate: () => {},
    owners: { "draft-locations": store2 },
  });
  assertEquals(restoredCount, 1);
  assertEquals(store2.get("local/s1")?.directory, "/p1");
  assertEquals(store2.get("local/s1")?.taskID, "t1");
  assertEquals(store2.get("local/stale"), undefined);
  assertEquals(store2.delete("local/s1"), true);
  assertEquals(store2.get("local/s1"), undefined);
});

Deno.test("createEntityStateStore overlay reactivity reveals amber lamp when higher priority clears", () => {
  const key = entityKey("session", "s1");
  let base: Record<string, EntityState> = {
    [key]: baseEntity("session", "s1", "working"),
  };
  let overlay = new Map<string, number>([[key, 1]]);
  const store = createEntityStateStore({
    read: () => base,
    overlay: () => overlay,
  });
  store.observe("all", "historical");

  // Working wins while recording unsentDrafts.
  assertEquals(store.get(key)?.state, "working");
  assertEquals(store.get(key)?.unsentDrafts, 1);
  assertEquals(
    [...store.values()].map((v) => [v.id, v.state, v.unsentDrafts]),
    [
      ["s1", "working", 1],
    ],
  );

  // Higher priority clears -> falls back to amber dependencies.
  const transitions: Array<[string, string]> = [];
  store.subscribe((t) => transitions.push([t.from, t.to]));
  base = { [key]: baseEntity("session", "s1", "none") };
  store.observe([key], "live");
  assertEquals(store.get(key)?.state, "dependencies");
  assertEquals(store.get(key)?.unsentDrafts, 1);
  assertEquals(transitions, [["working", "dependencies"]]);

  // Clearing draft -> transitions to none.
  overlay = new Map();
  store.observe([key], "live");
  assertEquals(store.get(key)?.state, "none");
  assertEquals(store.get(key)?.unsentDrafts, undefined);
  assertEquals(transitions, [["working", "dependencies"], [
    "dependencies",
    "none",
  ]]);
  store.stop();
});

Deno.test("project-projection lifts inactive projects on unsent draft and keeps sidebar timer honest", () => {
  const inbox = emptyInbox();
  inbox.projects = [{
    directory: "/p",
    added: true,
    inactive: true,
    lastVisit: 1,
  }];
  const projKey = entityKey("project", "/p");
  let base: Record<string, EntityState> = {
    [projKey]: baseEntity("project", "/p", "none", { stateSince: 1_000 }),
  };
  let overlay = new Map<string, number>();
  const entities = createEntityStateStore({
    read: () => base,
    overlay: () => overlay,
  });
  entities.observe("all", "historical");

  const projection = createProjectProjection({
    entry: () => undefined,
    inbox: () => inbox,
    entities: () => entities,
  });
  projection.inbox(inbox);
  assertEquals(projection.row("/p", 10_000)?.section, "inactive");

  // Unsent draft turns project amber, lifts from inactive -> live, and does NOT show terminal timer.
  overlay = new Map([[projKey, 1]]);
  entities.observe([projKey], "live");
  projection.entities([projKey]);
  const draftRow = projection.row("/p", 10_000);
  assertEquals(draftRow?.status, "dependencies");
  assertEquals(draftRow?.unsentDrafts, 1);
  assertEquals(draftRow?.section, "live");
  assertEquals(draftRow?.timer?.kind, "visit");
  assertEquals(
    draftRow?.timer?.title?.includes("Terminal running") ?? false,
    false,
  );

  // Adding a real terminal dependency restores the terminal timer.
  base = {
    [projKey]: baseEntity("project", "/p", "dependencies", {
      dependencies: 1,
      stateSince: 1_000,
    }),
  };
  entities.observe([projKey], "live");
  projection.entities([projKey]);
  const bothRow = projection.row("/p", 10_000);
  assertEquals(bothRow?.dependencies, 1);
  assertEquals(bothRow?.unsentDrafts, 1);
  assertEquals(
    bothRow?.timer?.title?.includes("Terminal running") ?? false,
    true,
  );

  // inboxProjects also forwards unsentDrafts and avoids false terminal timer.
  const rows = inboxProjects([], {
    ...inbox,
    entities: {
      [projKey]: baseEntity("project", "/p", "dependencies", {
        unsentDrafts: 1,
        stateSince: 1_000,
      }),
    },
  }, 10_000);
  assertEquals(rows[0]?.unsentDrafts, 1);
  assertEquals(rows[0]?.timer?.kind, "visit");
  assertEquals(
    rows[0]?.timer?.title?.includes("Terminal running") ?? false,
    false,
  );
  entities.stop();
});

Deno.test("tabs, projectDraftStripTab, task-navigation, breadcrumbs, and helperPreview forward unsentDrafts", () => {
  const inbox = emptyInbox();
  const s1 = makeEntry("s1", "/p");
  const s2 = makeEntry("s2", "/p");
  const task: TaskRecord = {
    id: "t1",
    directory: "/p",
    name: "Task 1",
    order: 0,
    sessions: ["s1"],
  };
  inbox.tasks = [task];
  const entries = fixtureEntries([s1, s2], inbox.tasks);

  const sessionKey1 = entityKey("session", "s1");
  const taskKey1 = entityKey("task", taskEntityID("task", "t1"));
  const discoveredKey = entityKey("task", taskEntityID("discovered", "/p"));
  const draftPendingKey = entityKey("session", "draft-1");

  const overlay = new Map<string, number>([
    [sessionKey1, 1],
    [taskKey1, 1],
    [discoveredKey, 1],
    [draftPendingKey, 1],
  ]);
  const entities = createEntityStateStore({
    read: () => ({
      [sessionKey1]: baseEntity("session", "s1", "none", { opened: true }),
      [taskKey1]: baseEntity("task", taskEntityID("task", "t1"), "none"),
      [discoveredKey]: baseEntity(
        "task",
        taskEntityID("discovered", "/p"),
        "none",
      ),
    }),
    overlay: () => overlay,
  });
  entities.observe("all", "historical");

  const tabs = createTabs(() => Promise.resolve(task));
  tabs.update({ directory: "/p", entries, inbox, entities });
  const taskTabs = tabs.taskTabs();
  assertEquals(taskTabs[0]?.status, "dependencies");
  assertEquals(taskTabs[0]?.unsentDrafts, 1);
  assertEquals(tabs.taskMembers("t1")[0]?.unsentDrafts, 1);
  assertEquals(tabs.discovered()?.status, "dependencies");
  assertEquals(tabs.discovered()?.unsentDrafts, 1);

  const draftTab = projectDraftStripTab(
    {
      id: "draft-1",
      target: {
        sidecarId: "local",
        directory: "/p",
        kind: "new-task",
        draftID: "draft-1",
        name: "New Task",
      },
      label: "New Task",
      phase: "draft",
      name: "New Task",
    },
    entities,
    1,
  );
  assertEquals(draftTab.status, "dependencies");
  assertEquals(draftTab.unsentDrafts, 1);

  const nav = createTaskNavigation(
    () => task,
    undefined,
    {
      entry: (_p, id) => entries.find((e) => e.id === id),
      entities: () => entities,
    },
  );
  nav.accept({
    sidecarId: "local",
    directory: "/p",
    kind: "task",
    taskID: "t1",
    member: "s1",
  });
  nav.waiting(
    { sidecarId: "local", directory: "/p", kind: "task", taskID: "t1" },
    {
      id: "draft-1",
      target: {
        sidecarId: "local",
        directory: "/p",
        kind: "task",
        taskID: "t1",
      },
      label: "New session",
      phase: "draft",
    },
  );
  assertEquals(nav.allWaiting?.().length, 1);
  const view = nav.current();
  const s1Crumb = view.crumbs.find((c) => c.key === "s1");
  const pendingCrumb = view.crumbs.find((c) => c.key === "draft-1");
  assertEquals(s1Crumb?.lamp.state, "dependencies");
  assertEquals(s1Crumb?.unsentDrafts, 1);
  assertEquals(pendingCrumb?.lamp.state, "dependencies");
  assertEquals(pendingCrumb?.unsentDrafts, 1);

  const trail = taskBreadcrumbs(task, entries, [task], undefined, {
    seen: {},
    finishes: {},
    entities: {
      [sessionKey1]: baseEntity("session", "s1", "dependencies", {
        unsentDrafts: 1,
      }),
    },
  });
  assertEquals(trail[0]?.unsentDrafts, 1);

  assertEquals(
    helperPreview({ id: "s1", title: "Helper", entities }).status,
    "Unsent draft",
  );

  // Reference identity stability check when draft count unchanged
  const firstTab = tabs.taskTabs()[0];
  assertStrictEquals(tabs.taskTabs()[0], firstTab);

  tabs.stop();
  entities.stop();
});

Deno.test("DraftLocationStore integrates with ServerResources overlay for reload restoration of unleased projects", () => {
  const drafts = createDrafts();
  const locations = createDraftLocationStore({
    activeKeys: () => drafts.unsentKeys(),
  });
  const key = sessionKey("local", "s-unleased");
  drafts.writer(key)((d: Draft) => ({ ...d, input: "saved before reload" }));
  locations.set(key, {
    directory: "/other-project",
    projectDirectory: "/other-project",
    taskID: "t-other",
    taskDirectory: "/other-project",
  });

  // Simulate reload into fresh stores without index metadata for /other-project yet.
  const storage = memoryStorage();
  const r1 = createReload({
    storage,
    navigate: () => {},
    owners: { drafts, "draft-locations": locations },
  });
  r1.checkpoint();

  const drafts2 = createDrafts();
  const locations2 = createDraftLocationStore({
    activeKeys: () => drafts2.unsentKeys(),
  });
  createReload({
    storage,
    navigate: () => {},
    owners: { drafts: drafts2, "draft-locations": locations2 },
  });

  const overlay = computeUnsentDraftOverlay({
    sidecarId: "local",
    unsentKeys: drafts2.unsentKeys("local"),
    entry: () => undefined, // Project not leased yet after reload!
    resolveDirectory: (d) => d,
    location: (k) => locations2.get(k),
  });
  assertEquals(overlay.counts.get(entityKey("project", "/other-project")), 1);
  assertEquals(
    overlay.counts.get(entityKey("task", taskEntityID("task", "t-other"))),
    1,
  );
  assertEquals(overlay.byProject.get("/other-project"), ["s-unleased"]);
});

Deno.test("resolveDraftAttentionDestination separates real native sessions from pending client-side draft IDs", () => {
  const pendingDraft = {
    id: "draft-tab-1",
    sidecarId: "local",
    directory: "/p",
    kind: "project" as const,
    phase: "draft" as const,
  };
  const creatingDraft = {
    id: "draft-tab-2",
    sidecarId: "local",
    directory: "/p",
    kind: "project" as const,
    phase: "creating" as const,
  };

  // Prefers real native session over pending draft tab.
  assertEquals(
    resolveDraftAttentionDestination(["s-real"], [pendingDraft]),
    { kind: "session", sessionID: "s-real" },
  );

  // Filters out any pending draft ID even if mixed into draftSessions.
  assertEquals(
    resolveDraftAttentionDestination(
      ["draft-tab-1", "s-real"],
      [pendingDraft],
    ),
    { kind: "session", sessionID: "s-real" },
  );

  // Pending draft only -> returns tagged pending-draft target, never a native session.
  assertEquals(
    resolveDraftAttentionDestination(["draft-tab-1"], [pendingDraft]),
    { kind: "pending-draft", draftID: "draft-tab-1" },
  );
  assertEquals(
    resolveDraftAttentionDestination([], [pendingDraft]),
    { kind: "pending-draft", draftID: "draft-tab-1" },
  );

  // Non-draft phase pending creation is excluded from both native session and pending-draft fallback.
  assertEquals(
    resolveDraftAttentionDestination(["draft-tab-2"], [creatingDraft]),
    undefined,
  );

  // Explicit excludePendingIDs prevents pending IDs from leaking into session navigation.
  assertEquals(
    resolveDraftAttentionDestination(
      ["draft-other"],
      [],
      new Set(["draft-other"]),
    ),
    undefined,
  );

  // computeUnsentDraftOverlay keeps byProject strictly real native sessions and puts pending drafts in pendingByProject.
  const overlay = computeUnsentDraftOverlay({
    sidecarId: "local",
    unsentKeys: [
      sessionKey("local", "draft-tab-1"),
      sessionKey("local", "s-real"),
    ],
    entry: (id) => (id === "s-real" ? { directory: "/p" } : undefined),
    resolveDirectory: (d) => d,
    pendingDrafts: [pendingDraft],
  });
  assertEquals(overlay.byProject.get("/p"), ["s-real"]);
  assertEquals(overlay.pendingByProject.get("/p")?.map((p) => p.id), [
    "draft-tab-1",
  ]);
});

Deno.test("createDraftLocationStore.prune and drafts.drop remove cleared draft locations", () => {
  const store = createDraftLocationStore();
  store.set("local/s1", { directory: "/p1", projectDirectory: "/p1" });
  store.set("local/s2", { directory: "/p2", projectDirectory: "/p2" });
  store.set("remote/s3", { directory: "/p3", projectDirectory: "/p3" });

  // Pruning local/ removes cleared local/s2 while preserving active local/s1 and remote/s3.
  assertEquals(store.prune(new Set(["local/s1"]), "local/"), true);
  assertEquals(store.get("local/s1")?.directory, "/p1");
  assertEquals(store.get("local/s2"), undefined);
  assertEquals(store.get("remote/s3")?.directory, "/p3");
  assertEquals(store.prune(new Set(["local/s1"]), "local/"), false);

  // drafts.drop triggers onDrop so the in-memory DraftLocationStore deletes the key immediately.
  const drafts = createDrafts(undefined, {
    scope: "test-drop-prune",
    unavailable: () => {},
    onDrop: (key) => store.delete(key),
  });
  drafts.writer("local/s1")((d: Draft) => ({ ...d, input: "hello" }));
  assertEquals(store.get("local/s1")?.directory, "/p1");
  drafts.drop("local/s1");
  assertEquals(store.get("local/s1"), undefined);
});
