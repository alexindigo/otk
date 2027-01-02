// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createInbox, inboxProjects } from "../inbox.ts";
import { createProjectProjection } from "../project-projection.ts";
import { projectReleased } from "../project-retention.ts";
import {
  entityKey,
  type EntityState,
  type InboxSnapshot,
  type ProjectSummary,
} from "@otk/protocol";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import { age, formatAgeSpoken } from "../format.ts";
import { projectStatusTimer, sidebarTimer } from "../sidebar-timer.ts";
import type { MergedMetadata } from "../index.ts";
import { shellEntry } from "./shell-fixture.ts";

function prunedChildProjection() {
  const summary = (directory: string): ProjectSummary => ({
    directory,
    status: "none",
    unseenCount: 0,
    sessionCount: directory === "/child" ? 0 : 1,
    hasSessions: directory !== "/child",
    lastActivity: 1,
    authority: "current",
    archived: directory === "/child",
    availability: directory === "/child" ? "removed" : "present",
    scopes: directory === "/child" ? ["/child", "/child/src"] : [directory],
    topology: {
      repoID: "repo",
      canonicalRoot: directory === "/child" ? "/root" : directory,
      leafDirectory: directory,
    },
  });
  let snapshot: InboxSnapshot = {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    summaries: Object.fromEntries(
      ["/root", "/other", "/child"].map((d) => [d, summary(d)]),
    ),
  };
  const values: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => values });
  const projection = createProjectProjection({
    entry: () => undefined,
    entities: () => entities,
  });
  projection.inbox(snapshot);
  return {
    projection,
    values,
    get snapshot() {
      return snapshot;
    },
    update(child?: ProjectSummary, baseline = true) {
      const summaries = { ...snapshot.summaries };
      if (child) summaries["/child"] = child;
      else delete summaries["/child"];
      snapshot = { ...snapshot, summaries };
      return projection.inbox(
        snapshot,
        baseline ? undefined : {
          baseline: false,
          projects: ["/child"],
          sessions: [],
          tasks: false,
          discovery: false,
        },
      );
    },
  };
}

for (
  const field of [
    "archived",
    "availability",
    "canonicalRoot",
    "scopes",
    "removed",
  ] as const
) {
  for (const baseline of field === "removed" ? [true] : [true, false]) {
    Deno.test(`summary-only child ${field} ${baseline ? "baseline" : "delta"} changes invalidate its canonical roots without zombie projects`, () => {
      const f = prunedChildProjection(), p = f.projection;
      assertEquals(p.row("/child", 0), undefined);
      const before = p.input("/root").version!,
        other = p.input("/other").version!;
      const child = f.snapshot.summaries!["/child"];
      f.update(
        field === "removed" ? undefined : {
          ...child,
          ...(field === "archived" ? { archived: false } : {}),
          ...(field === "availability"
            ? { availability: "present" as const }
            : {}),
          ...(field === "canonicalRoot"
            ? { topology: { ...child.topology!, canonicalRoot: "/other" } }
            : {}),
          ...(field === "scopes" ? { scopes: ["/child", "/child/new"] } : {}),
        },
        baseline,
      );
      assertEquals(p.input("/root").version! > before, true);
      if (field === "canonicalRoot") {
        assertEquals(p.input("/other").version! > other, true);
      }
      if (field === "archived") {
        assertEquals(p.input("/root").discoveredDirectories, [
          "/child",
          "/child/src",
          "/root",
        ]);
      }
      assertEquals(p.row("/child", 0), undefined);
      p.inbox(f.snapshot);
      assertEquals(p.row("/child", 0), undefined);
      assertEquals(p.scopes("/root"), ["/root"]);
    });
  }
}

for (const key of ["checkout", "project", "all"] as const) {
  Deno.test(`summary-only child ${key} entity invalidation refreshes parent membership and native scopes`, () => {
    const f = prunedChildProjection(), p = f.projection;
    const before = p.input("/root").version!;
    const entityKind = key === "project" ? "project" : "checkout";
    f.values[entityKey(entityKind, "/child")] = {
      ...presentedEntity(entityKind, "/child", "finished"),
      liveWork: true,
    };
    p.entities(key === "all" ? "all" : [entityKey(key, "/child")]);
    assertEquals(p.input("/root").version! > before, true);
    assertEquals(p.contributingLeaves("/root"), ["/root", "/child"]);
    assertEquals(p.sessionMapScopes("/root"), [
      "/child",
      "/child/src",
      "/root",
    ]);
    assertEquals(
      p.input("/root").discoveredDirectories,
      p.sessionMapScopes("/root"),
    );
    assertEquals(p.row("/child", 0), undefined);
  });
}

Deno.test("D79: run and attention timers format the same duration identically", () => {
  const start = 1234;
  for (
    const [ms, text] of [
      [30_800, "now"],
      [2 * 60_000, "2m"],
      [3_600_000 + 30_800, "1h"],
      [3_600_000 + 2 * 60_000 + 30_800, "1h 2m"],
    ] as const
  ) {
    // Right-panel Sessions task timer keeps its existing run behavior.
    const taskRun = sidebarTimer("working", start, start + ms)!;
    const projectRun = sidebarTimer("working", start, start + ms, "project")!;
    const attention = sidebarTimer("finished", start, start + ms, "project")!;
    assertEquals(
      [taskRun.kind, projectRun.kind, attention.kind],
      ["run", "run", "attention"],
    );
    assertEquals(taskRun.time.text, attention.time.text);
    assertEquals(projectRun.time.text, attention.time.text);
    assertEquals(projectRun.time.parts, attention.time.parts);
    assertEquals(projectRun.time.text, text);
  }
  // Right-panel Sessions list leaves non-working states without a timer.
  assertEquals(sidebarTimer("finished", start, start + 60_000), undefined);
  assertEquals(sidebarTimer("none", start, start + 60_000), undefined);
  // Unknown stateSince shows nothing for project rows.
  assertEquals(
    projectStatusTimer("none", undefined, start + 60_000),
    undefined,
  );
  assertEquals(
    projectStatusTimer("working", undefined, start + 60_000),
    undefined,
  );
  // Spoken labels for every status reference.
  assertEquals(formatAgeSpoken(undefined, "working"), "Working, just started");
  assertEquals(
    formatAgeSpoken("2 minutes", "working"),
    "Working for 2 minutes",
  );
  assertEquals(
    formatAgeSpoken(undefined, "blocked"),
    "Waiting for you, just started",
  );
  assertEquals(
    formatAgeSpoken("5 minutes", "blocked"),
    "Waiting for you for 5 minutes",
  );
  assertEquals(formatAgeSpoken(undefined, "finished"), "Finished just now");
  assertEquals(formatAgeSpoken("1 hour", "finished"), "Finished 1 hour ago");
  assertEquals(
    formatAgeSpoken(undefined, "dependencies"),
    "Terminal running, just started",
  );
  assertEquals(
    formatAgeSpoken("3 hours", "dependencies"),
    "Terminal running for 3 hours",
  );
  assertEquals(formatAgeSpoken(undefined, "quiet"), "No activity, just now");
  assertEquals(formatAgeSpoken("4 hours", "quiet"), "No activity for 4 hours");
});

Deno.test("D79: project timer uses stateSince for all states, including inactive and stale reconnects", () => {
  for (
    const [status, kind, tone, reference] of [
      ["working", "run", "muted", "working"],
      ["blocked", "attention", "default", "blocked"],
      ["finished", "attention", "default", "finished"],
      ["none", "visit", "default", "quiet"],
      ["dependencies", "visit", "default", "dependencies"],
    ] as const
  ) {
    const directory = "/p";
    const since = 90_000;
    const inbox: InboxSnapshot = {
      projects: [{ directory, added: true, inactive: false, lastVisit: 0 }],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      discovered: [directory],
      entities: {
        [entityKey("project", directory)]: {
          ...presentedEntity("project", directory, status),
          runStartedAt: 10_000,
          stateSince: since,
        },
      },
    };
    const store = createEntityStateStore({ read: () => inbox.entities });
    const projection = createProjectProjection({
      entry: () => undefined,
      entities: () => store,
    });
    const check = (now: number, expected: unknown) => {
      const row = projection.row(directory, now)!;
      assertEquals(row.status, status);
      assertEquals(Reflect.get(row, "timer"), expected, status);
      assertEquals(
        Reflect.get(inboxProjects([], inbox, now)[0], "timer"),
        expected,
        status,
      );
    };
    if (status === "none") {
      // Inactive rows also use stateSince (never frozen at inactiveAt).
      inbox.projects[0].inactive = true;
      inbox.projects[0].inactiveAt = 100_000;
      projection.inbox(inbox);
      const time = age(since, 210_000, "quiet");
      check(210_000, { kind, tone, time, title: time.spoken });
      inbox.projects[0] = { ...inbox.projects[0], inactive: false };
    }
    projection.inbox(inbox);
    for (const now of [120_000, 150_000]) {
      const time = age(since, now, reference);
      check(now, { kind, tone, time, title: time.spoken });
    }
    if (status === "none") {
      const now = 3_810_000;
      const time = age(since, now, "quiet");
      check(now, { kind, tone, time, title: time.spoken });
      assertEquals(projection.row(directory, now)?.timer?.time.text, "1h");
    }
    // Addendum B1 #2: when entity store becomes stale (disconnected), lamp goes
    // gray while the row keeps its last known time without disappearing or jumping.
    store.stale(true);
    const staleRow = projection.row(directory, 210_000)!;
    assertEquals(staleRow.status, "none");
    const keptTime = age(since, 210_000, reference);
    const kept: unknown = {
      kind,
      tone,
      time: keptTime,
      title: keptTime.spoken,
    };
    assertEquals(Reflect.get(staleRow, "timer"), kept);
    store.stale(false);
  }
});

Deno.test("archive is independent of inactive policy; only live attention escapes it", () => {
  for (const inactive of [false, true]) {
    for (const status of ["working", "blocked", "finished", "none"] as const) {
      const inbox: InboxSnapshot = {
        projects: [{
          directory: "/tree",
          added: true,
          inactive,
          lastVisit: 0,
        }],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/tree": {
            directory: "/tree",
            status,
            hasSessions: true,
            sessionCount: 1,
            unseenCount: status === "finished" ? 1 : 0,
            lastActivity: 1,
            authority: "current",
            availability: "removed",
            ...{ archived: true },
            topology: {
              repoID: "repo",
              canonicalRoot: "/repo",
              leafDirectory: "/tree",
              parentDirectory: "/repo",
            },
          },
        },
      };
      inbox.entities = {
        "project:/tree": presentedEntity(
          "project",
          "/tree",
          status,
          status === "finished",
        ),
      };
      const store = createEntityStateStore({ read: () => inbox.entities });
      const rows = createProjectProjection({
        entry: () => undefined,
        entities: () => store,
      });
      rows.inbox(inbox);
      for (
        const row of [rows.row("/tree", 0)!, inboxProjects([], inbox, 0)[0]]
      ) {
        assertEquals("archived" in row && row.archived, true);
        assertEquals(
          row.group,
          status === "working" || status === "blocked" ? "active" : "archived",
        );
        assertEquals(
          row.section,
          status === "working" || status === "blocked" ? "live" : "archived",
        );
        assertEquals(row.annotation, "removed");
        assertEquals(row.inactive, inactive && status === "none");
      }
    }
  }
});

Deno.test("INV-A records have identical section and annotation in both projections", () => {
  const root = "/home/user/Projects/atmosphera";
  const repoID = "c427c4a79e5b39bebe7cdd8db416e53f7fef36f7";
  const records = [["configqml", 2], ["edge-scroll", 2], ["hot-corners", 1], [
    "locker",
    3,
  ]] as const;
  for (const inactive of [false, true]) {
    for (const status of ["finished", "working", "blocked", "none"] as const) {
      const inbox: InboxSnapshot = {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {},
      };
      for (const [name, count] of records) {
        const directory = root + "." + name;
        inbox.projects.push({
          directory,
          inactive,
          added: true,
          lastVisit: 1,
        });
        inbox.summaries![directory] = {
          directory,
          status,
          hasSessions: true,
          sessionCount: count,
          unseenCount: status === "none" ? 0 : count,
          lastActivity: 1,
          authority: "current",
          availability: "removed",
          archived: true,
          memberships: [{
            source: "opencode-v2:/home/user/.local/share/opencode/opencode.db",
            repoID,
            directory,
            leafDirectory: directory,
            kind: "worktree",
            inventory: "current",
            availability: "removed",
          }],
          topology: {
            repoID,
            canonicalRoot: root,
            leafDirectory: directory,
            parentDirectory: root,
          },
        };
      }
      inbox.entities = Object.fromEntries(
        Object.keys(inbox.summaries ?? {}).map((
          id,
        ) => [
          entityKey("project", id),
          presentedEntity("project", id, status, status === "finished"),
        ]),
      );
      const store = createEntityStateStore({ read: () => inbox.entities });
      const projection = createProjectProjection({
        entry: () => undefined,
        entities: () => store,
      });
      projection.inbox(inbox);
      const other = inboxProjects([], inbox, 2);
      for (const row of other) {
        const keyed = projection.row(row.directory, 2)!;
        assertEquals(
          row.group,
          status === "working" || status === "blocked" ? "active" : "archived",
        );
        assertEquals([keyed.section, keyed.annotation, keyed.group], [
          row.section,
          row.annotation,
          row.group,
        ]);
        assertEquals(
          row.section,
          status === "working" || status === "blocked" ? "live" : "archived",
        );
        assertEquals(row.annotation, "removed");
      }
    }
  }
});

Deno.test("deleted family members cannot keep project unread contributions", () => {
  for (const tracked of [false, true]) {
    for (const hasSummary of [false, true]) {
      const parent = { ...shellEntry("parent"), sidecarId: "s" };
      let child: MergedMetadata = {
        ...shellEntry("child", "/p", parent.id),
        sidecarId: "s",
      };
      const summary: ProjectSummary = {
        directory: "/p",
        status: "none",
        sessionCount: 1,
        unseenCount: 0,
        lastActivity: 1,
        authority: "current",
      };
      const inbox: InboxSnapshot = {
        projects: tracked
          ? [{
            directory: "/p",
            added: true,
            inactive: false,
            lastVisit: 0,
          }]
          : [],
        tasks: [],
        seen: {},
        finishes: { [child.id]: 10 },
        supervision: {
          [child.id]: { state: "finishedUnseen", terminal: 10, unseen: true },
        },
        pathTemplates: [],
        ...(hasSummary ? { summaries: { "/p": summary } } : {}),
      };
      // Decision 62: which members count is the server owner's rule
      // (tests/unit/core/entity-states_test.ts); rows show its project state.
      const entities: Record<string, EntityState> = inbox.entities = {};
      const store = createEntityStateStore({ read: () => entities });
      const rows = createProjectProjection({
        entry: (id) => id === parent.id ? parent : child,
        entities: () => store,
      });
      rows.inbox(inbox);
      rows.update([parent.id, child.id]);
      const check = (expected: boolean) => {
        const key = entityKey("project", "/p");
        entities[key] = presentedEntity(
          "project",
          "/p",
          expected ? "finished" : "none",
          expected,
        );
        rows.entities([key]);
        assertEquals(rows.row("/p", 0)?.unread, expected);
        assertEquals(
          inboxProjects([parent, child], inbox, 0)[0].unread,
          expected,
        );
      };
      check(true);
      child = { ...child, deleted: { at: 11, how: "provider" } };
      rows.update([child.id]);
      check(false);
      inbox.finishes[child.id] = 12;
      rows.inbox(inbox, {
        baseline: false,
        projects: [],
        sessions: [child.id],
        tasks: false,
        discovery: false,
      });
      check(false);
      child = { ...child, deleted: undefined };
      rows.update([child.id]);
      check(true);
      inbox.seen[child.id] = 12;
      inbox.supervision![child.id] = {
        state: "none",
        terminal: 12,
        unseen: false,
      };
      rows.inbox(inbox, {
        baseline: false,
        projects: [],
        sessions: [child.id],
        tasks: false,
        discovery: false,
      });
      check(false);
    }
  }
});

Deno.test("project rows consume entity state and inventory summaries without any session entries", () => {
  const inbox = createInbox({
    call: () => Promise.reject(new Error("No reads expected")),
  });
  const rows = createProjectProjection({
    entry: () => undefined,
    entities: () => inbox.entities,
  });
  inbox.observeChanges((changes) => rows.inbox(inbox.state.inbox, changes));
  const summary: ProjectSummary = {
    directory: "/other",
    status: "working",
    sessionCount: 7,
    unseenCount: 0,
    lastActivity: 42,
    authority: "current",
  };
  inbox.receive({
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
      summaries: { "/other": summary },
      entities: {
        "project:/other": presentedEntity("project", "/other", "working"),
      },
    },
  });
  assertEquals(rows.row("/other", 0)?.status, "working");
  assertEquals(rows.row("/other", 0)?.sessionCount, 7);
  assertEquals(rows.row("/other", 0)?.sessionIDs, "");
  inbox.receive({
    t: "inbox.summaries",
    generation: "g",
    from: 0,
    revision: 1,
    summaries: [{ ...summary, status: "finished", unseenCount: 1 }],
  });
  assertEquals(
    rows.row("/other", 0)?.status,
    "working",
    "summary cannot change the lamp",
  );
  inbox.receive({
    t: "inbox.entities",
    generation: "g",
    entityRevision: 1,
    live: true,
    entities: {
      "project:/other": presentedEntity("project", "/other", "finished", true),
    },
  });
  assertEquals(rows.row("/other", 0)?.status, "finished");
  assertEquals(rows.row("/other", 0)?.unread, true);
  inbox.receive({
    t: "inbox.summaries",
    generation: "g",
    from: 0,
    revision: 1,
    summaries: [summary],
  });
  assertEquals(
    rows.row("/other", 0)?.status,
    "finished",
    "Duplicate summary regressed newer authority",
  );
  inbox.receive({
    t: "inbox.summaries",
    generation: "g",
    from: 1,
    revision: 2,
    summaries: [],
    remove: ["/other"],
  });
  assertEquals(rows.row("/other", 0), undefined);
  inbox.stop();
});

Deno.test("project lamps consume server supervision independently of metadata and population readiness", () => {
  let entry: MergedMetadata = {
    id: "tstv1-retained",
    directory: "/retained",
    sidecarId: "local",
    title: "Retained",
    projectID: "p",
    parentID: undefined,
    status: "idle",
    activityAuthority: "unknown",
    archived: false,
    timeCreated: 1,
    timeUpdated: 2,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const model = createInbox({
    call: () => Promise.reject(new Error("No reads expected")),
  });
  const rows = createProjectProjection({
    entry: () => entry,
    entities: () => model.entities,
  });
  model.observeChanges((changes) => {
    rows.inbox(model.state.inbox, changes);
    if (changes.baseline || changes.entities) {
      rows.entities(changes.baseline ? "all" : changes.entities!);
    }
  });
  rows.update([entry.id]);
  const summary: ProjectSummary = {
    directory: entry.directory,
    status: null,
    sessionCount: null,
    unseenCount: null,
    lastActivity: null,
    authority: "unknown",
  };
  model.receive({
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
      summaries: { [entry.directory]: summary },
    },
  });
  assertEquals(rows.row(entry.directory, 0)?.sessionCount, null);
  assertEquals(rows.row(entry.directory, 0)?.unread, false);
  entry = { ...entry, status: "busy", activityAuthority: "current" };
  rows.update([entry.id]);
  assertEquals(rows.row(entry.directory, 0)?.status, "none");
  model.receive({
    t: "inbox.patch",
    generation: "g",
    from: 0,
    revision: 1,
    ops: [{ op: "finish", sessionID: entry.id, time: 3 }],
  });
  entry = { ...entry, status: "idle" };
  rows.update([entry.id]);
  assertEquals(rows.row(entry.directory, 0)?.status, "none");
  assertEquals(rows.row(entry.directory, 0)?.unread, false);
  model.receive({
    t: "inbox.patch",
    generation: "g",
    from: 1,
    revision: 2,
    ops: [{
      op: "supervision",
      sessionID: entry.id,
      value: { state: "finishedUnseen", terminal: 3, unseen: true },
    }],
  });
  model.receive({
    t: "inbox.entities",
    generation: "g",
    entityRevision: 1,
    live: true,
    entities: {
      [`project:${entry.directory}`]: presentedEntity(
        "project",
        entry.directory,
        "finished",
        true,
      ),
    },
  });
  assertEquals(rows.row(entry.directory, 0)?.unread, true);
  assertEquals(rows.row(entry.directory, 0)?.summary?.unseenCount, null);
  model.receive({
    t: "inbox.patch",
    generation: "g",
    from: 2,
    revision: 4,
    ops: [{ op: "seen", sessionID: entry.id, time: 4 }, {
      op: "supervision",
      sessionID: entry.id,
      value: { state: "none", terminal: 3, unseen: false },
    }],
  });
  model.receive({
    t: "inbox.entities",
    generation: "g",
    entityRevision: 2,
    live: true,
    entities: {
      [`project:${entry.directory}`]: presentedEntity(
        "project",
        entry.directory,
        "none",
      ),
    },
  });
  assertEquals(
    rows.row(entry.directory, 0)?.unread,
    false,
    "An unknown population never erases a known acknowledgement",
  );
  model.receive({
    t: "inbox.summaries",
    generation: "g",
    from: 0,
    revision: 1,
    summaries: [{
      ...summary,
      status: "none",
      sessionCount: 7,
      unseenCount: 0,
      lastActivity: 42,
      authority: "current",
    }],
  });
  entry = { ...entry, status: "busy" };
  rows.update([entry.id]);
  assertEquals(
    rows.row(entry.directory, 0)?.status,
    "none",
    "Server authority never borrows raw session status",
  );
  assertEquals(rows.row(entry.directory, 0)?.sessionCount, 7);
  model.stop();
});

Deno.test("known idle authority renders without session metadata or known population counts", () => {
  const rows = createProjectProjection({ entry: () => undefined });
  rows.inbox({
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    summaries: {
      "/idle": {
        directory: "/idle",
        status: "none",
        authority: "current",
        sessionCount: null,
        unseenCount: null,
        lastActivity: null,
      },
    },
  });
  assertEquals(rows.row("/idle", 0)?.status, "none");
  assertEquals(rows.row("/idle", 0)?.sessionCount, null);
  assertEquals(rows.row("/idle", 0)?.unread, false);
  assertEquals(rows.row("/idle", 0)?.unseenCount, null);
  assertEquals(rows.row("/idle", 0)?.source, "index");
});

Deno.test("createProjectProjection dirties inherited quiet children on incremental parent inactive toggle", () => {
  const model = createInbox({
    call: () => Promise.reject(new Error("No reads expected")),
  });
  const rows = createProjectProjection({
    entry: () => undefined,
    entities: () => model.entities,
  });
  const dirtiedBatches: (readonly string[])[] = [];
  model.observeChanges((changes) => {
    dirtiedBatches.push(rows.inbox(model.state.inbox, changes));
    if (changes.baseline || changes.entities) {
      rows.entities(changes.baseline ? "all" : changes.entities!);
    }
  });
  model.receive({
    t: "inbox.snapshot",
    generation: "g",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      projects: [{
        directory: "/repo",
        added: true,
        inactive: false,
        lastVisit: 1,
      }],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      summaries: {
        "/repo": {
          directory: "/repo",
          hasSessions: true,
          status: "none",
          sessionCount: 1,
          unseenCount: 0,
          lastActivity: 1,
          authority: "current",
          topology: {
            repoID: "repo",
            canonicalRoot: "/repo",
            leafDirectory: "/repo",
          },
        },
        "/repo.wt": {
          directory: "/repo.wt",
          hasSessions: true,
          status: "none",
          sessionCount: 1,
          unseenCount: 0,
          lastActivity: 1,
          authority: "current",
          topology: {
            repoID: "repo",
            canonicalRoot: "/repo",
            leafDirectory: "/repo.wt",
            parentDirectory: "/repo",
          },
        },
      },
    },
  });
  assertEquals(rows.row("/repo", 0)?.section, "live");
  assertEquals(rows.row("/repo.wt", 0)?.section, "live");
  assertEquals(projectReleased(rows.row("/repo.wt", 0)!), false);

  dirtiedBatches.length = 0;
  model.receive({
    t: "inbox.patch",
    generation: "g",
    from: 0,
    revision: 1,
    ops: [{
      op: "project.upsert",
      project: {
        directory: "/repo",
        added: true,
        inactive: true,
        policy: "inactive",
        lastVisit: 1,
        inactiveAt: 10,
      },
    }],
  });
  assertEquals(dirtiedBatches.at(-1)?.includes("/repo"), true);
  assertEquals(dirtiedBatches.at(-1)?.includes("/repo.wt"), true);
  assertEquals(rows.row("/repo.wt", 0)?.section, "inactive");
  assertEquals(rows.row("/repo.wt", 0)?.inactive, true);
  assertEquals(projectReleased(rows.row("/repo.wt", 0)!), true);

  dirtiedBatches.length = 0;
  model.receive({
    t: "inbox.patch",
    generation: "g",
    from: 1,
    revision: 2,
    ops: [{
      op: "project.upsert",
      project: {
        directory: "/repo",
        added: true,
        inactive: false,
        lastVisit: 15,
      },
    }],
  });
  assertEquals(dirtiedBatches.at(-1)?.includes("/repo"), true);
  assertEquals(dirtiedBatches.at(-1)?.includes("/repo.wt"), true);
  assertEquals(rows.row("/repo.wt", 0)?.section, "live");
  assertEquals(rows.row("/repo.wt", 0)?.inactive, false);
  assertEquals(projectReleased(rows.row("/repo.wt", 0)!), false);
  model.stop();
});
