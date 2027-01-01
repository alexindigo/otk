// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import type { InboxBaseline, InboxSnapshot } from "@otk/protocol";
import {
  entityKey,
  type EntityState,
  projectSessionHierarchy,
  type ProjectSummary,
} from "@otk/protocol";
import {
  createInbox,
  type InboxChanges,
  type InboxRpc,
  sameOpenedProjection,
} from "../inbox.ts";
import { createState, type StateFactory } from "../state.ts";
import { createSessionTree } from "../session-tree.ts";

const snapshot = (): InboxSnapshot => ({
  projects: [{
    directory: "/p",
    added: true,
    inactive: false,
    lastVisit: 1,
  }],
  tasks: [{ id: "t", directory: "/p", name: "Kept", order: 0, sessions: [] }],
  seen: {},
  finishes: {},
  pathTemplates: [],
});

Deno.test("a combined Open update settles both Close and Open by exact request tag", async () => {
  const keys = ["close", "reopen"];
  const saved = Promise.withResolvers<void>();
  const model = createInbox({
    call: (async (_method: unknown, params: { opened: boolean }) => {
      await saved.promise;
      return params.opened;
    }) as InboxRpc["call"],
    intent: () => ({ clientID: "ui", key: keys.shift()! }),
  });
  const changes: unknown[] = [];
  model.observeChanges((change) => changes.push(change));
  const sessionID = "tstv1-helper";
  const value: EntityState = {
    id: sessionID,
    kind: "session",
    state: "none",
    previous: "none",
    opened: true,
    openedAt: 100,
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  };
  const key = entityKey("session", sessionID);
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: { ...snapshot(), entities: { [key]: value } },
  });
  const close = model.setOpened(sessionID, false);
  assertEquals(model.openedMarks().has(sessionID), false);
  const reopen = model.setOpened(sessionID, true);
  assertEquals(model.openedMarks().get(sessionID), { pendingOrder: 2 });
  model.receive({
    t: "inbox.opened",
    generation: "a",
    echoes: [{ sessionID, request: { clientID: "other", key: "reopen" } }],
  });
  assertEquals(model.openedMarks().get(sessionID), { pendingOrder: 2 });

  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 1,
    live: true,
    entities: { [key]: { ...value, openedAt: 200 } },
  });
  assertEquals(model.openedMarks().get(sessionID), { openedAt: 200 });
  const echoes = [
    { sessionID, request: { clientID: "ui", key: "close" } },
    { sessionID, request: { clientID: "ui", key: "reopen" } },
  ];
  model.receive({
    t: "inbox.opened",
    generation: "a",
    echoes,
  });
  assertEquals(model.openedMarks().get(sessionID), { openedAt: 200 });
  assertEquals(changes.at(-1), {
    baseline: false,
    openedEchoes: echoes,
    projects: [],
    sessions: [],
    tasks: false,
    discovery: false,
  });
  saved.resolve();
  assertEquals(await Promise.all([close, reopen]), [false, true]);
  model.stop();
});

Deno.test("a non-applied Open receipt retires only that choice without a publication", async () => {
  const stale = Promise.withResolvers<boolean>();
  const fresh = Promise.withResolvers<boolean>();
  const calls: unknown[] = [];
  const keys = ["old", "fresh"];
  const model = createInbox({
    call: ((_: unknown, params: unknown) => {
      calls.push(params);
      return (calls.length === 1 ? stale : fresh).promise;
    }) as InboxRpc["call"],
    intent: () => ({ clientID: "ui", key: keys.shift()! }),
  });
  try {
    const sessionID = "tstv1-helper";
    const old = model.setOpened(sessionID, true, undefined, {
      id: "t",
      closeRevision: 0,
    });
    assertEquals(model.openedMarks().get(sessionID), { pendingOrder: 1 });
    const newer = model.setOpened(sessionID, true, undefined, {
      id: "t",
      closeRevision: 1,
    });
    stale.resolve(false);
    assertEquals(await old, false);
    assertEquals(model.openedMarks().get(sessionID), { pendingOrder: 2 });
    fresh.resolve(false);
    assertEquals(await newer, false);
    assertEquals(model.openedMarks().has(sessionID), false);
    assertEquals(calls, [
      { sessionID, opened: true, task: { id: "t", closeRevision: 0 } },
      { sessionID, opened: true, task: { id: "t", closeRevision: 1 } },
    ]);
  } finally {
    model.stop();
  }
});

Deno.test("sameOpenedProjection compares opened facts rather than entity identity", () => {
  const value: EntityState = {
    id: "s",
    kind: "session",
    state: "working",
    previous: "none",
    opened: true,
    openedAt: 100,
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const unrelated: EntityState = { ...value, state: "finished" };
  assertEquals(sameOpenedProjection(value, unrelated), true);
  assertEquals(sameOpenedProjection(value, { ...value, openedAt: 200 }), false);
  assertEquals(
    sameOpenedProjection(value, { ...value, opened: undefined }),
    false,
  );
  assertEquals(sameOpenedProjection(undefined, undefined), true);
  assertEquals(
    sameOpenedProjection(undefined, { opened: undefined, openedAt: undefined }),
    true,
  );
  assertEquals(
    sameOpenedProjection(undefined, { opened: undefined, openedAt: 100 }),
    false,
  );
});

for (const savedFirst of [false, true]) {
  Deno.test(`unrelated entity updates keep Close projected (${savedFirst ? "saved" : "in flight"})`, async () => {
    const result = Promise.withResolvers<boolean>();
    const model = createInbox({
      call: (() => result.promise) as InboxRpc["call"],
      intent: () => ({ clientID: "ui", key: "close" }),
    });
    const value: EntityState = {
      id: "s",
      kind: "session",
      state: "working",
      previous: "none",
      opened: true,
      openedAt: 100,
      counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
    };
    const key = entityKey("session", value.id);
    try {
      model.receive({
        t: "inbox.snapshot",
        generation: "a",
        revision: 0,
        inbox: { ...snapshot(), entities: { [key]: value } },
      });
      const close = model.setOpened(value.id, false);
      assertEquals(model.openedMarks().has(value.id), false);
      if (savedFirst) {
        result.resolve(false);
        await close;
      }
      const updated: EntityState = {
        ...value,
        state: "finished",
        previous: "working",
        counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
      };
      model.receive({
        t: "inbox.entities",
        generation: "a",
        entityRevision: 1,
        live: true,
        entities: { [key]: updated },
      });
      assertEquals(model.openedMarks().has(value.id), false);
      result.resolve(false);
      await close;
      assertEquals(model.openedMarks().has(value.id), false);
      model.receive({
        t: "inbox.entities",
        generation: "a",
        entityRevision: 2,
        live: true,
        entities: { [key]: { ...updated, opened: undefined } },
      });
      assertEquals(model.openedMarks().has(value.id), false);
    } finally {
      result.resolve(false);
      model.stop();
    }
  });
}

for (const initial of ["opened", "closed", "absent"] as const) {
  for (const savedFirst of [false, true]) {
    Deno.test(`rapid Open then Close stays closed (${initial}, Open receipt ${savedFirst ? "before" : "after"} patch)`, async () => {
      const openResult = Promise.withResolvers<boolean>();
      const closeResult = Promise.withResolvers<boolean>();
      const keys = ["open", "close"];
      const model = createInbox({
        call: ((_: unknown, params: { opened: boolean }) =>
          (params.opened ? openResult : closeResult).promise) as InboxRpc[
            "call"
          ],
        intent: () => ({ clientID: "ui", key: keys.shift()! }),
      });
      const value: EntityState = {
        id: "s",
        kind: "session",
        state: "none",
        previous: "none",
        opened: initial === "opened" ? true : undefined,
        openedAt: 100,
        counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      };
      const key = entityKey("session", value.id);
      try {
        model.receive({
          t: "inbox.snapshot",
          generation: "a",
          revision: 0,
          inbox: {
            ...snapshot(),
            entities: initial === "absent" ? {} : { [key]: value },
          },
        });
        const open = model.setOpened(value.id, true);
        const close = model.setOpened(value.id, false);
        assertEquals(model.openedMarks().has(value.id), false);
        if (savedFirst) {
          openResult.resolve(true);
          await open;
        }
        const opened: EntityState = { ...value, opened: true, openedAt: 200 };
        model.receive({
          t: "inbox.entities",
          generation: "a",
          entityRevision: 1,
          live: true,
          entities: { [key]: opened },
        });
        assertEquals(model.openedMarks().has(value.id), false);
        model.receive({
          t: "inbox.opened",
          generation: "a",
          echoes: [{
            sessionID: value.id,
            request: { clientID: "ui", key: "open" },
          }],
        });
        assertEquals(model.openedMarks().has(value.id), false);
        openResult.resolve(true);
        await open;
        assertEquals(model.openedMarks().has(value.id), false);
        closeResult.resolve(false);
        await close;
        assertEquals(model.openedMarks().has(value.id), false);
        model.receive({
          t: "inbox.entities",
          generation: "a",
          entityRevision: 2,
          live: true,
          entities: { [key]: { ...opened, opened: undefined } },
        });
        model.receive({
          t: "inbox.opened",
          generation: "a",
          echoes: [{
            sessionID: value.id,
            request: { clientID: "ui", key: "close" },
          }],
        });
        assertEquals(model.openedMarks().has(value.id), false);
      } finally {
        openResult.resolve(true);
        closeResult.resolve(false);
        model.stop();
      }
    });
  }
}

for (const reconnect of [false, true]) {
  Deno.test(`queued Opens then Close ${reconnect ? "permit an external reopen after reconnect" : "wait for the exact preceding Open echo"}`, async () => {
    const results = [
      Promise.withResolvers<boolean>(),
      Promise.withResolvers<boolean>(),
      Promise.withResolvers<boolean>(),
    ];
    const keys = ["first", "second", "close"];
    let call = 0;
    const model = createInbox({
      call: (() => results[call++].promise) as InboxRpc["call"],
      intent: () => ({ clientID: "ui", key: keys.shift()! }),
    });
    const value: EntityState = {
      id: "s",
      kind: "session",
      state: "none",
      previous: "none",
      opened: true,
      openedAt: 100,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    };
    const key = entityKey("session", value.id);
    try {
      model.receive({
        t: "inbox.snapshot",
        generation: "a",
        revision: 0,
        inbox: { ...snapshot(), entities: { [key]: value } },
      });
      const first = model.setOpened(value.id, true);
      const second = model.setOpened(value.id, true);
      const close = model.setOpened(value.id, false);
      results[0].resolve(true);
      await first;
      results[1].resolve(true);
      await second;
      model.receive({
        t: "inbox.entities",
        generation: "a",
        entityRevision: 1,
        live: true,
        entities: { [key]: { ...value, openedAt: 200 } },
      });
      assertEquals(model.openedMarks().has(value.id), false);
      if (reconnect) {
        model.receive({ t: "welcome" } as Parameters<typeof model.receive>[0]);
        model.receive({
          t: "inbox.snapshot",
          generation: "b",
          revision: 0,
          inbox: {
            ...snapshot(),
            entities: { [key]: { ...value, openedAt: 400 } },
          },
        });
        assertEquals(model.openedMarks().get(value.id), { openedAt: 400 });
      } else {
        model.receive({
          t: "inbox.opened",
          generation: "a",
          echoes: [{
            sessionID: value.id,
            request: { clientID: "ui", key: "first" },
          }],
        });
        assertEquals(model.openedMarks().has(value.id), false);
        model.receive({
          t: "inbox.entities",
          generation: "a",
          entityRevision: 2,
          live: true,
          entities: { [key]: { ...value, openedAt: 300 } },
        });
        assertEquals(model.openedMarks().has(value.id), false);
        model.receive({
          t: "inbox.opened",
          generation: "a",
          echoes: [{
            sessionID: value.id,
            request: { clientID: "ui", key: "second" },
          }],
        });
        assertEquals(model.openedMarks().has(value.id), false);
      }
      results[2].resolve(false);
      await close;
      assertEquals(
        model.openedMarks().get(value.id),
        reconnect ? { openedAt: 400 } : undefined,
      );
    } finally {
      results.forEach((result) => result.resolve(false));
      model.stop();
    }
  });
}

for (const failed of [false, true]) {
  Deno.test(`a ${failed ? "failed" : "non-applied"} preceding Open releases the Close dependency`, async () => {
    const firstResult = Promise.withResolvers<boolean>();
    const openResult = Promise.withResolvers<boolean>();
    const closeResult = Promise.withResolvers<boolean>();
    const keys = ["first", "open", "close"];
    const results = [firstResult, openResult, closeResult];
    let call = 0;
    const model = createInbox({
      call: (() => results[call++].promise) as InboxRpc["call"],
      intent: () => ({ clientID: "ui", key: keys.shift()! }),
    });
    const value: EntityState = {
      id: "s",
      kind: "session",
      state: "none",
      previous: "none",
      opened: true,
      openedAt: 100,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    };
    const key = entityKey("session", value.id);
    try {
      model.receive({
        t: "inbox.snapshot",
        generation: "a",
        revision: 0,
        inbox: { ...snapshot(), entities: { [key]: value } },
      });
      const first = model.setOpened(value.id, true);
      const open = model.setOpened(value.id, true);
      const close = model.setOpened(value.id, false);
      firstResult.resolve(true);
      await first;
      if (failed) {
        openResult.reject(new Error("Open failed"));
        await assertRejects(() => open, Error, "Open failed");
      } else {
        openResult.resolve(false);
        await open;
      }
      assertEquals(model.openedMarks().has(value.id), false);
      closeResult.resolve(false);
      await close;
      assertEquals(model.openedMarks().has(value.id), false);
      model.receive({
        t: "inbox.entities",
        generation: "a",
        entityRevision: 1,
        live: true,
        entities: { [key]: { ...value, openedAt: 150 } },
      });
      assertEquals(model.openedMarks().has(value.id), false);
      model.receive({
        t: "inbox.opened",
        generation: "a",
        echoes: [{
          sessionID: value.id,
          request: { clientID: "ui", key: "first" },
        }],
      });
      assertEquals(model.openedMarks().has(value.id), false);
      model.receive({
        t: "inbox.entities",
        generation: "a",
        entityRevision: 2,
        live: true,
        entities: { [key]: { ...value, openedAt: 200 } },
      });
      assertEquals(model.openedMarks().get(value.id), { openedAt: 200 });
    } finally {
      firstResult.resolve(false);
      openResult.resolve(false);
      closeResult.resolve(false);
      model.stop();
    }
  });
}

for (const recoveredFirst of [true, false]) {
  Deno.test(`a lost Close echo cannot mask a server reopen (receipt ${recoveredFirst ? "before" : "after"} baseline)`, async () => {
    const result = Promise.withResolvers<boolean>();
    const model = createInbox({
      call: (() => result.promise) as InboxRpc["call"],
      intent: () => ({ clientID: "ui", key: "close" }),
    });
    const sessionID = "tstv1-helper";
    const value: EntityState = {
      id: sessionID,
      kind: "session",
      state: "none",
      previous: "none",
      opened: true,
      openedAt: 100,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    };
    const key = entityKey("session", sessionID);
    model.receive({
      t: "inbox.snapshot",
      generation: "a",
      revision: 0,
      inbox: { ...snapshot(), entities: { [key]: value } },
    });
    const close = model.setOpened(sessionID, false);
    assertEquals(model.openedMarks().has(sessionID), false);
    await Promise.resolve(); // dispatch the Close, but withhold its result and echo
    model.receive({ t: "welcome" } as Parameters<typeof model.receive>[0]);
    if (recoveredFirst) {
      result.resolve(false);
      assertEquals(await close, false);
      assertEquals(model.openedMarks().has(sessionID), false);
    }
    model.receive({
      t: "inbox.snapshot",
      generation: "b",
      revision: 0,
      inbox: {
        ...snapshot(),
        entities: { [key]: { ...value, openedAt: 200 } },
      },
    });
    assertEquals(model.openedMarks().get(sessionID), { openedAt: 200 });
    result.resolve(false); // recovered Close receipt, not a fresh Close
    assertEquals(await close, false);
    assertEquals(model.openedMarks().get(sessionID), { openedAt: 200 });
    model.stop();
  });
}

Deno.test("a scoped task answer follows accepted snapshot and summary rekeys", () => {
  const scope = "/checkout/subdir";
  const summary = (directory: string): ProjectSummary => ({
    directory,
    scopes: [scope],
    topology: {
      repoID: "native",
      leafDirectory: directory,
      canonicalRoot: directory,
    },
    status: "none",
    sessionCount: null,
    unseenCount: 0,
    lastActivity: 0,
    authority: "current",
  });
  const model = createInbox(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => 3,
    undefined,
    () => scope,
  );
  const task = { ...snapshot().tasks[0], directory: scope };
  model.receive({
    t: "inbox.snapshot",
    epoch: 3,
    generation: "a",
    revision: 0,
    inbox: {
      ...snapshot(),
      tasks: [task],
      summaries: { "/checkout": summary("/checkout") },
    },
  });
  assertEquals(model.projectTasks("/checkout"), [task]);
  assertEquals(model.projectTasks(scope), undefined);
  model.receive({
    t: "inbox.summaries",
    generation: "a",
    from: 0,
    revision: 2,
    summaries: [summary("/moved")],
    remove: ["/checkout"],
  });
  assertEquals(model.projectTasks("/checkout"), undefined);
  assertEquals(model.projectTasks("/moved"), [task]);
  const updated = { ...task, name: "Updated" };
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 0,
    revision: 1,
    ops: [{ op: "task.upsert", task: updated }],
  });
  assertEquals(model.projectTasks("/moved"), [updated]);
  model.stop();
});

Deno.test("entity patches use the existing inbox revision fence and preserve unrelated identities", () => {
  const model = createInbox({
    call: () => Promise.reject(new Error("unused")),
  });
  const entity: EntityState = {
    kind: "session",
    id: "s",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const key = entityKey(entity.kind, entity.id);
  const baseline = { ...snapshot(), entities: { [key]: entity } };
  const changes: InboxChanges[] = [];
  model.observeChanges((change) => changes.push(change));
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: baseline,
  });
  const project = model.state.inbox.projects[0];
  const updated = {
    ...entity,
    state: "blocked" as const,
    cause: "permission" as const,
  };
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 2,
    live: true,
    entities: { [key]: updated },
  });
  assertEquals(model.state.inbox.entities?.[key], updated);
  assertStrictEquals(model.state.inbox.projects[0], project);
  assertEquals(
    baseline.entities[key],
    entity,
    "replica writes cannot mutate the received baseline",
  );
  assertEquals(changes.at(-1)?.entities, [key]);
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 1,
    live: true,
    remove: [key],
  });
  assertEquals(
    model.state.inbox.entities?.[key],
    updated,
    "stale entityRevision cannot remove newer state",
  );
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 3,
    live: true,
    remove: [key],
  });
  assertEquals(model.state.inbox.entities, {});
  assertEquals(changes.at(-1)?.entities, [key]);
  model.stop();
});

Deno.test("Inbox serialization matches a baseline after keyed entity admissions", () => {
  const model = createInbox({
    call: () => Promise.reject(new Error("unused")),
  });
  const working = (id: string): EntityState => ({
    kind: "session",
    id,
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  });
  const first = working("a"), last = working("z");
  const a = entityKey(first.kind, first.id), z = entityKey(last.kind, last.id);
  const base = { ...snapshot(), entities: { [z]: last } };
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: base,
  });
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 1,
    live: true,
    entities: { [a]: first },
  });
  assertEquals(
    JSON.stringify(model.state.inbox),
    JSON.stringify({
      ...base,
      entities: { [a]: first, [z]: last },
    }),
  );
  model.stop();
});
Deno.test("selected work can paint before the baseline without losing its revision fence", () => {
  const model = createInbox(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => 2,
    undefined,
    undefined,
    () => 2,
  );
  const state: EntityState = {
    kind: "session",
    id: "s",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const key = entityKey(state.kind, state.id);
  const frame = {
    t: "inbox.entities",
    generation: "a",
    entityRevision: 3,
    entities: { [key]: state },
    selection: { epoch: 2, sessionID: state.id, composerLink: "running" },
  } as const;
  model.receive(frame);
  assertEquals(model.entities.get(key), { ...state, composerLink: "running" });
  assertEquals(model.state.ready, false);
  model.receive({
    t: "inbox.snapshot",
    epoch: 2,
    generation: "a",
    revision: 0,
    entityRevision: 2,
    inbox: snapshot(),
  });
  assertEquals(model.entities.get(key), { ...state, composerLink: "running" });
  // Stale selection epoch does NOT clear composerLink, and foreign generation is dropped.
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 3,
    selection: { epoch: 1, sessionID: null },
  });
  model.receive({
    t: "inbox.entities",
    generation: "old",
    entityRevision: 4,
    remove: [key],
  });
  assertEquals(model.entities.get(key), { ...state, composerLink: "running" });
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 4,
    remove: [key],
    selection: { epoch: 2, sessionID: null },
  });
  assertEquals(model.entities.get(key), undefined);
  model.stop();
});

Deno.test("single inbox.entities stream delivers liveWork and helper state atomically on one entityRevision fence", () => {
  const key = entityKey("session", "parent");
  const helper = {
    id: "helper",
    kind: "helper",
    label: "Helper",
    title: "Independent helper",
    state: "working",
  } as const;
  const parent = (
    work: boolean,
    liveWork?: readonly [typeof helper],
  ): EntityState => ({
    kind: "session",
    id: "parent",
    state: work ? "working" : "none",
    previous: "none",
    counts: { blocked: 0, working: Number(work), finished: 0, unseen: 0 },
    evidence: {
      work,
      permissions: 0,
      questions: 0,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      ...(liveWork ? { liveWork } : {}),
    },
  });
  const model = createInbox(
    { call: () => Promise.reject(new Error("unused")) },
    undefined,
    undefined,
    () => 2,
    undefined,
    undefined,
    () => 2,
  );
  model.receive({
    t: "inbox.snapshot",
    epoch: 2,
    generation: "a",
    revision: 0,
    entityRevision: 1,
    inbox: { ...snapshot(), entities: { [key]: parent(false) } },
  });
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 2,
    live: true,
    entities: { [key]: parent(true, [helper]) },
    selection: { epoch: 2, sessionID: "parent", composerLink: "running" },
  });
  assertEquals(model.entities.get(key)?.evidence?.work, true);
  assertEquals(model.entities.get(key)?.evidence?.liveWork, [helper]);
  assertEquals(model.entities.get(key)?.composerLink, "running");
  // Older baseline cannot regress newer entityRevision.
  model.receive({
    t: "inbox.snapshot",
    epoch: 2,
    generation: "a",
    revision: 1,
    entityRevision: 2,
    inbox: { ...snapshot(), entities: { [key]: parent(false) } },
  });
  assertEquals(model.entities.get(key)?.evidence?.work, true);
  assertEquals(model.entities.get(key)?.evidence?.liveWork, [helper]);
  // Newer entityRevision clears liveWork atomically.
  model.receive({
    t: "inbox.entities",
    generation: "a",
    entityRevision: 3,
    live: true,
    entities: { [key]: parent(true) },
  });
  assertEquals(model.entities.get(key)?.evidence?.liveWork, undefined);
  assertEquals(model.entities.get(key)?.composerLink, "running");
  model.stop();
});

Deno.test("changed inbox baselines preserve unchanged entity records by key", () => {
  const model = createInbox({
    call: () => Promise.reject(new Error("unused")),
  });
  const entity = (id: string): EntityState => ({
    id,
    kind: "session",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  });
  const a = entityKey("session", "a"), b = entityKey("session", "b");
  const inbox = {
    ...snapshot(),
    entities: { [a]: entity("a"), [b]: entity("b") },
  };
  model.receive({ t: "inbox.snapshot", generation: "s", revision: 1, inbox });
  const previousA = model.entities.get(a), previousB = model.entities.get(b);
  const next = structuredClone(inbox);
  next.entities[b].state = "blocked";
  model.receive({
    t: "inbox.snapshot",
    generation: "s",
    revision: 2,
    inbox: next,
  });
  assertStrictEquals(model.entities.get(a), previousA);
  assertEquals(previousB?.state, "working");
  assertEquals(model.entities.get(b)?.state, "blocked");
  model.stop();
});

Deno.test("accepted inbox facts and keyed observers are current before a deferred binding publishes", () => {
  const pending: (() => void)[] = [];
  const factory: StateFactory = (initial) => {
    const visible = structuredClone(initial);
    const store = createState(initial);
    return {
      ...store,
      state: visible,
      update(change) {
        store.update(change);
        pending.push(() => Object.assign(visible, structuredClone(initial)));
      },
    };
  };
  const model = createInbox(
    { call: () => Promise.reject(new Error("unused")) },
    factory,
  );
  const observed: boolean[] = [];
  model.observeChanges(() =>
    observed.push(model.state.inbox.projects[0]?.inactive ?? false)
  );
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: snapshot(),
  });
  while (pending.length) pending.shift()!();
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 0,
    revision: 2,
    ops: [
      {
        op: "project.upsert",
        project: { ...snapshot().projects[0], inactive: true },
      },
      { op: "finish", sessionID: "s", time: 20 },
    ],
  });
  assertEquals(model.state.inbox.projects[0].inactive, true);
  assertEquals(model.state.inbox.finishes.s, 20);
  assertEquals(observed, [false, true]);
  model.stop();
});
Deno.test("inbox patches preserve unrelated identities and coalesce gap recovery", async () => {
  let calls = 0, resolve!: (value: InboxBaseline) => void;
  const model = createInbox({
    call: () => {
      calls++;
      return new Promise<InboxBaseline>((yes) => {
        resolve = yes;
      });
    },
  } as InboxRpc);
  const changes: InboxChanges[] = [];
  model.observeChanges((change) => changes.push(change));
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: snapshot(),
  });
  const task = model.state.inbox.tasks[0],
    project = model.state.inbox.projects[0];
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 0,
    revision: 1,
    ops: [{ op: "seen", sessionID: "opcv1-ses_a", time: 10 }],
  });
  assertEquals(model.state.inbox.seen, { "opcv1-ses_a": 10 });
  assertStrictEquals(model.state.inbox.tasks[0], task);
  assertStrictEquals(model.state.inbox.projects[0], project);
  assertEquals(changes.at(-1), {
    baseline: false,
    projects: [],
    sessions: ["opcv1-ses_a"],
    tasks: false,
    discovery: false,
  });
  for (let i = 0; i < 10; i++) {
    model.receive({
      t: "inbox.patch",
      generation: "a",
      from: 4,
      revision: 5,
      ops: [{ op: "finish", sessionID: "opcv1-ses_a", time: 20 }],
    });
  }
  assertEquals(calls, 1);
  assertEquals(changes.length, 2, "rejected gaps cannot dirty projection keys");
  assertEquals(model.state.inbox.finishes, {});
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 6,
    inbox: { ...snapshot(), seen: { "opcv1-ses_a": 30 } },
  });
  resolve({ generation: "a", revision: 2, inbox: snapshot() });
  await new Promise((yes) => setTimeout(yes, 0));
  assertEquals(model.state.inbox.seen, { "opcv1-ses_a": 30 });
  assertEquals(
    calls,
    1,
    "A newer accepted baseline already covers this recovery",
  );
});

Deno.test("a cleared discovery failure matches the reconnect baseline", () => {
  const rpc = { call: () => Promise.reject(new Error("unused")) };
  const model = createInbox(rpc);
  const restarted = createInbox(rpc);
  const inbox = { ...snapshot(), discovered: ["/p"] };
  const failure = {
    code: "discovery.unavailable",
    retry: "new-intent" as const,
    diagnosticID: "scan",
  };
  model.receive({ t: "inbox.snapshot", generation: "a", revision: 0, inbox });
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 0,
    revision: 1,
    ops: [{ op: "discovery", directories: [], failure }],
  });
  assertStrictEquals(model.state.inbox.discoveryFailure, failure);
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 1,
    revision: 2,
    ops: [{ op: "discovery", directories: ["/p"] }],
  });
  const cleared = model.state.inbox;
  assertEquals(Object.hasOwn(cleared, "discoveryFailure"), false);

  model.receive({ t: "welcome" } as Parameters<typeof model.receive>[0]);
  const baseline = {
    t: "inbox.snapshot" as const,
    generation: "b",
    revision: 0,
    inbox: { ...snapshot(), discovered: ["/p"] },
  };
  model.receive(baseline);
  assertEquals(model.state.ready, true);
  assertStrictEquals(model.state.inbox, cleared);
  restarted.receive({
    ...baseline,
    inbox: { ...baseline.inbox, discoveryFailure: undefined },
  });
  assertEquals(Object.hasOwn(restarted.state.inbox, "discoveryFailure"), false);
  assertEquals(cleared, restarted.state.inbox);
  model.stop();
  restarted.stop();
});

Deno.test("inbox reconnect accepts only its new baseline and fences retired recovery", async () => {
  let resolve!: (value: InboxBaseline) => void;
  const model = createInbox({
    call: () =>
      new Promise<InboxBaseline>((yes) => {
        resolve = yes;
      }),
  } as InboxRpc);
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 8,
    inbox: snapshot(),
  });
  model.receive({
    t: "inbox.patch",
    generation: "other",
    from: 8,
    revision: 9,
    ops: [{ op: "templates", values: ["old"] }],
  });
  // Welcome resets only transport authority; last-good metadata stays visible.
  model.receive({ t: "welcome" } as Parameters<typeof model.receive>[0]);
  model.receive({
    t: "inbox.snapshot",
    generation: "b",
    revision: 0,
    inbox: { ...snapshot(), pathTemplates: ["new"] },
  });
  resolve({ generation: "a", revision: 99, inbox: snapshot() });
  await new Promise((yes) => setTimeout(yes, 0));
  assertEquals(model.state.inbox.pathTemplates, ["new"]);
});

Deno.test("retired inbox recovery releases its read and cannot publish after server removal", async () => {
  let resolve!: (value: InboxBaseline) => void, signal: AbortSignal | undefined;
  const model = createInbox(
    {
      call: (_method: string, _params: unknown, input: AbortSignal) => {
        signal = input;
        return new Promise<InboxBaseline>((yes) => {
          resolve = yes;
        });
      },
    } as InboxRpc,
  );
  model.receive({
    t: "inbox.snapshot",
    generation: "a",
    revision: 0,
    inbox: snapshot(),
  });
  model.receive({
    t: "inbox.patch",
    generation: "a",
    from: 2,
    revision: 3,
    ops: [{ op: "templates", values: ["late"] }],
  });
  model.stop();
  assertEquals(signal?.aborted, true);
  resolve({
    generation: "a",
    revision: 3,
    inbox: { ...snapshot(), pathTemplates: ["late"] },
  });
  await new Promise((yes) => setTimeout(yes, 0));
  assertEquals(model.state.inbox.pathTemplates, []);
});
Deno.test("Sessions grouping joins independent hierarchy and in-place task publication", () => {
  for (const rowFirst of [false, true]) {
    const model = createInbox({
      call: () => Promise.reject(new Error("unused")),
    });
    const baseline = snapshot();
    const task = { ...baseline.tasks[0], name: "Renamed", sessions: ["s"] };
    if (rowFirst) baseline.tasks = [];
    model.receive({
      t: "inbox.snapshot",
      generation: "a",
      revision: 0,
      inbox: baseline,
    });
    const tree = createSessionTree();
    const entry = {
      id: "s",
      directory: "/p",
      title: "Session",
      timeCreated: 1,
    };
    const unassigned = projectSessionHierarchy([entry], []).get("s");
    const assigned = projectSessionHierarchy([entry], [task]).get("s");
    let entries = [{ ...entry, hierarchy: undefined as typeof assigned }];
    const tasks = model.state.inbox.tasks;
    const rows = () => tree.rows(entries, tasks, "/p");
    const group = () => rows().find((row) => row.kind === "session")?.group;
    assertEquals(group(), "membership-pending");
    entries = [{ ...entry, hierarchy: rowFirst ? assigned : unassigned }];
    assertEquals(group(), rowFirst ? "membership-pending" : "discovered");
    model.receive({
      t: "inbox.patch",
      generation: "a",
      from: 0,
      revision: 1,
      ops: [{ op: "task.upsert", task }],
    });
    assertStrictEquals(model.state.inbox.tasks, tasks);
    assertEquals(tasks, [task]);
    assertEquals(
      rows().find((row) => row.kind === "heading" && row.group === "t")?.title,
      "Renamed",
    );
    assertEquals(group(), rowFirst ? "t" : "discovered");
    if (!rowFirst) entries = [{ ...entry, hierarchy: assigned }];
    assertEquals(group(), "t");
    model.stop();
  }
});
