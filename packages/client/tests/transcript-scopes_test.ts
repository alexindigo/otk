// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type BodyTarget,
  type ClientSession,
  createTranscriptScopes,
  incomingDemand,
  type ScopeRef,
  type TranscriptDemand,
} from "../mod.ts";
import { shellEntry, shellFixture, shellTask } from "./shell-fixture.ts";

Deno.test("project acquisition without selection cannot replace a retained warm body scope with empty membership", () => {
  const f = shellFixture(), demands: TranscriptDemand[] = [];
  const session = {
    demand: (value: TranscriptDemand) => demands.push(value),
    transcripts: {},
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [shellEntry("a")],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "one",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      },
    });
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      selected: { sidecarId: "local", sessionID: "a" },
      screen: true,
    });
    assertEquals(demands.at(-1)?.scope?.directory, "/p");
    owner.update({
      project: { sidecarId: "local", directory: "/q" },
      screen: true,
    });
    assertEquals(demands.at(-1)?.scope, undefined);
    assertEquals(demands.at(-1)?.sessions, []);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("pending inbox readiness cannot conflate different project scope keys", () => {
  const f = shellFixture(), scopes: string[] = [];
  f.resources.scope = (project) => {
    if (project) scopes.push(project.directory);
  };
  const session = { demand() {}, transcripts: {} } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      screen: true,
    });
    owner.update({
      project: { sidecarId: "local", directory: "/q" },
      screen: true,
    });
    assertEquals(scopes, ["/p", "/q"]);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("an accepted route replaces view demand without taking over the committed body", () => {
  const f = shellFixture(), demands: TranscriptDemand[] = [];
  const selections: (string | undefined)[] = [];
  f.resources.scope = (_project, _sessions, target) => {
    selections.push(target?.sessionID);
  };
  const session = {
    demand: (value: TranscriptDemand) => demands.push(value),
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    const selected = { sidecarId: "local", sessionID: "a" };
    const pendingSelection = { sidecarId: "local", sessionID: "b" };
    owner.update({ selected, screen: true });
    owner.update({ selected, pendingSelection, screen: true });
    owner.update({ selected, screen: true });
    assertEquals(selections, ["a", "b", "a"]);
    assertEquals(demands.map((demand) => demand.selected), [
      selected,
      selected,
      selected,
    ]);
    // Its messages still start loading at once.
    assertEquals(demands.map((demand) => demand.incoming), [
      undefined,
      pendingSelection,
      undefined,
    ]);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("incoming demand names only a route that is not on screen yet", () => {
  const a = { sidecarId: "local", sessionID: "a" };
  const b = { sidecarId: "local", sessionID: "b", rootID: "root" };
  assertEquals(incomingDemand(true, a, b), {
    incoming: { sidecarId: "local", sessionID: "b" },
  });
  assertEquals(incomingDemand(true, undefined, a), { incoming: a });
  assertEquals(incomingDemand(true, a, { ...a, rootID: "root" }), {});
  assertEquals(incomingDemand(true, a, undefined), {});
  assertEquals(incomingDemand(false, undefined, a), {});
  assertEquals(
    incomingDemand(true, a, { ...b, metadataOnly: true as const }),
    {},
  );
});

Deno.test("ordinary digest metadata does not rebuild active body demand or scan the full catalog", () => {
  const f = shellFixture(), demands: TranscriptDemand[] = [];
  const session = {
    demand: (value: TranscriptDemand) => demands.push(value),
    transcripts: { preload() {} },
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [shellEntry("a"), shellEntry("other", "/q")],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      },
    });
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      selected: { sidecarId: "local", sessionID: "a" },
      screen: true,
    });
    const before = demands.length;
    let catalogs = 0;
    const entries = f.resources.indexEntries.bind(f.resources);
    f.resources.indexEntries = (id) => {
      catalogs++;
      return entries(id);
    };
    f.resources.receive("local", {
      t: "index.patch",
      rev: 1,
      ops: [{
        op: "digest",
        id: "other",
        revision: 1,
        summary: { state: "ready", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      }],
    });
    assertEquals(
      demands.length,
      before,
      "Unchanged membership cannot re-admit the scope",
    );
    assertEquals(
      catalogs,
      0,
      "The metadata owner already knows which identity changed",
    );
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("body scope uses nearest task ancestry but admits only the selected session; crumbs stay metadata-only", () => {
  const f = shellFixture();
  const demands: TranscriptDemand[] = [];
  const preloads: {
    target: BodyTarget;
    scope: ScopeRef;
    sessions: readonly BodyTarget[];
  }[] = [];
  const session = {
    demand: (value: TranscriptDemand) => demands.push(value),
    transcripts: {
      preload: (
        target: BodyTarget,
        scope: ScopeRef,
        sessions: readonly BodyTarget[],
      ) => preloads.push({ target, scope, sessions }),
    },
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [
        shellEntry("root"),
        shellEntry("other"),
        shellEntry("helper", "/p", "root"),
        shellEntry("sibling"),
        shellEntry("foreign", "/q"),
      ],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [shellTask("task", ["sibling", "root"])],
        seen: {},
        finishes: {},
        pathTemplates: [],
      },
    });
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      selected: { sidecarId: "local", sessionID: "helper" },
      screen: true,
    });
    assertEquals(demands.at(-1)?.scope, {
      sidecarId: "local",
      directory: "/p",
      taskID: "task",
    });
    assertEquals(demands.at(-1)?.sessions.map((t) => t.sessionID), [
      "helper",
    ]);
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      selected: { sidecarId: "local", sessionID: "helper" },
      screen: false,
    });
    assertEquals(demands.at(-1)?.selected, undefined);
    assertEquals(demands.at(-1)?.sessions.length, 1);
    assertEquals(preloads, []);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("initial and repeated attention/digest/finish metadata never preloads unselected task bodies", () => {
  const f = shellFixture();
  const preloads: unknown[][] = [];
  const session = {
    demand() {},
    transcripts: { preload: (...value: unknown[]) => preloads.push(value) },
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  const busy = { ...shellEntry("a"), status: "busy" as const };
  const inbox = {
    projects: [],
    tasks: [shellTask("task", ["a", "b"])],
    seen: {},
    finishes: {},
    pathTemplates: [],
  };
  try {
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [busy, shellEntry("b")],
    });
    assertEquals(preloads.length, 0);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox,
    });
    assertEquals(preloads, []);
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 1,
      entries: [{
        ...busy,
        digest: { state: "digesting", revision: 2, turns: {} },
      }, shellEntry("b")],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox,
    });
    assertEquals(preloads, []);
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 2,
      entries: [shellEntry("a"), shellEntry("b")],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: { ...inbox, finishes: { a: 9 } },
    });
    assertEquals(preloads, []);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: { ...inbox, finishes: { a: 9 } },
    });
    assertEquals(preloads, []);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: { ...inbox, finishes: { a: 10 } },
    });
    assertEquals(preloads, []);
    assertEquals(f.calls, []);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("distinct cross-project attention edges cannot admit transcript preload demand", () => {
  const f = shellFixture(), preloads: unknown[][] = [];
  const session = {
    demand() {},
    transcripts: { preload: (...value: unknown[]) => preloads.push(value) },
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  let revision = 0;
  const snapshot = (permissions: number, questions = 0) => {
    const row = shellEntry("a");
    row.attention.permissions = permissions;
    row.attention.questions = questions;
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: ++revision,
      entries: [row],
    });
  };
  try {
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      },
    });
    snapshot(1);
    assertEquals(preloads, []);
    snapshot(2);
    assertEquals(preloads, []);
    snapshot(1);
    assertEquals(preloads, []);
    snapshot(1, 1);
    assertEquals(preloads, []);
    snapshot(1, 1);
    assertEquals(preloads, []);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});

Deno.test("2.468a: transcript scopes refreshes tabs and scope demand on inbox.entities frames", () => {
  const f = shellFixture();
  const scopes: (readonly string[])[] = [];
  const originalScope = f.resources.scope.bind(f.resources);
  f.resources.scope = (project, sessions, target, crumbs) => {
    scopes.push([...(crumbs ?? [])]);
    return originalScope(project, sessions, target, crumbs);
  };
  const session = {
    demand() {},
    transcripts: { preload() {} },
  } as unknown as ClientSession;
  const owner = createTranscriptScopes({ resources: f.resources, session });
  try {
    f.resources.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [shellEntry("a"), shellEntry("b")],
    });
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "g-scopes",
      revision: 0,
      entityRevision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {},
      },
    });
    owner.update({
      project: { sidecarId: "local", directory: "/p" },
      selected: { sidecarId: "local", sessionID: "a" },
      screen: true,
    });
    const before = scopes.length;
    f.resources.receive("local", {
      t: "inbox.entities",
      generation: "g-scopes",
      entityRevision: 2,
      live: true,
      entities: {
        "project:/p": {
          kind: "project",
          id: "/p",
          state: "working",
          previous: "none",
          counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
        },
        "session:b": {
          kind: "session",
          id: "b",
          state: "working",
          previous: "none",
          opened: true,
          openedAt: 10,
          counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
        },
      },
    });
    assertEquals(scopes.length > before, true);
  } finally {
    owner.stop();
    f.resources.stop();
  }
});
