// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { EntityState, IndexMetadata } from "@otk/protocol";
import { entityKey } from "@otk/protocol";
import {
  type FinishChange,
  Finishes,
  finishesMigrations,
  OtkDb,
} from "@otk/store";
import { taskEntityPublishesGlobally } from "../../../core/features/inbox.ts";
import { projectTaskEntityChanges } from "../../../core/features/inbox-view.ts";
import { ProjectSummaries } from "../../../core/index/project-summaries.ts";
import {
  resolveSessionTerminal,
  shouldReconcileStalePersistedFinish,
  staleRetainedFinish,
} from "../../../core/index/supervision.ts";
import { tempDir, test } from "../../support/resources.ts";

const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };

function taskEntity(
  id: string,
  state: EntityState["state"],
  dependencies?: number,
): EntityState {
  return {
    kind: "task",
    id,
    state,
    previous: "none",
    counts,
    ...(dependencies ? { dependencies } : {}),
  };
}

function meta(extra: Partial<IndexMetadata> = {}): IndexMetadata {
  return {
    id: "tstv1-child",
    parentID: "tstv1-parent",
    directory: "/repo",
    projectID: "repo",
    title: "Child",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 100,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}

Deno.test("taskEntityPublishesGlobally publishes attended/dependency non-closed tasks and excludes quiet or closed tasks", () => {
  const closed = new Set(["closed-1"]);
  const isClosed = (id: string) => closed.has(id);

  assertEquals(
    taskEntityPublishesGlobally(
      taskEntity("task/open-1", "finished"),
      isClosed,
    ),
    true,
  );
  assertEquals(
    taskEntityPublishesGlobally(taskEntity("task/open-1", "none", 2), isClosed),
    true,
  );
  assertEquals(
    taskEntityPublishesGlobally(taskEntity("task/open-1", "none"), isClosed),
    false,
  );
  assertEquals(
    taskEntityPublishesGlobally(
      taskEntity("task/closed-1", "finished"),
      isClosed,
    ),
    false,
  );
  assertEquals(
    taskEntityPublishesGlobally(
      taskEntity("session/root-1", "working"),
      isClosed,
    ),
    true,
  );
  assertEquals(
    taskEntityPublishesGlobally(
      {
        kind: "project",
        id: "/repo",
        state: "finished",
        previous: "none",
        counts,
      },
      isClosed,
    ),
    false,
  );
  assertEquals(taskEntityPublishesGlobally(undefined, isClosed), false);
});

Deno.test("projectTaskEntityChanges delivers attended upserts, removes cleared remote tasks, and preserves local listed tasks", () => {
  const delivered = new Map<string, EntityState>();
  const remoteKey = entityKey("task", "task/remote");
  const localKey = entityKey("task", "task/local");
  const published = new Set<string>([remoteKey, localKey]);
  const listed = new Set<string>(["task/local"]);
  const states = new Set<string>([remoteKey, localKey]);

  const hooks = {
    isPublishedTask: (key: string) => published.has(key),
    isListedTask: (id: string) => listed.has(id),
    hasState: (key: string) => states.has(key),
  };

  // Remote attended task arrives even though it was not previously delivered.
  const remoteFinished = taskEntity("task/remote", "finished");
  const localFinished = taskEntity("task/local", "finished");
  assertEquals(
    projectTaskEntityChanges(
      [
        { value: { op: "entity.upsert", value: remoteFinished } },
        { value: { op: "entity.upsert", value: localFinished } },
      ],
      delivered,
      hooks,
    ),
    [
      { op: "entity.upsert", value: remoteFinished },
      { op: "entity.upsert", value: localFinished },
    ],
  );
  assertEquals(delivered.has(remoteKey), true);
  assertEquals(delivered.has(localKey), true);

  // Both clear to "none" and leave published set: remote emits entity.remove,
  // local emits entity.upsert(state="none").
  published.clear();
  const remoteNone = taskEntity("task/remote", "none");
  const localNone = taskEntity("task/local", "none");
  assertEquals(
    projectTaskEntityChanges(
      [
        { value: { op: "entity.upsert", value: remoteNone } },
        { value: { op: "entity.upsert", value: localNone } },
      ],
      delivered,
      hooks,
    ),
    [
      { op: "entity.remove", key: remoteKey },
      { op: "entity.upsert", value: localNone },
    ],
  );
  assertEquals(delivered.has(remoteKey), false);
  assertEquals(delivered.get(localKey)?.state, "none");

  // Subsequent quiet remote upsert is dropped.
  assertEquals(
    projectTaskEntityChanges(
      [{ value: { op: "entity.upsert", value: remoteNone } }],
      delivered,
      hooks,
    ),
    [],
  );

  // Close-triggered entity.remove keeps local task while its state still exists,
  // but retires it once state disappears.
  assertEquals(
    projectTaskEntityChanges(
      [{ value: { op: "entity.remove", key: localKey } }],
      delivered,
      hooks,
    ),
    [],
  );
  states.delete(localKey);
  assertEquals(
    projectTaskEntityChanges(
      [{ value: { op: "entity.remove", key: localKey } }],
      delivered,
      hooks,
    ),
    [{ op: "entity.remove", key: localKey }],
  );
});

Deno.test("ProjectSummaries.leaves returns all repository checkout leaves for canonical roots", () => {
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  summaries.authority("current");
  summaries.seed([
    {
      directory: "/repo",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      topology: {
        repoID: "repo",
        canonicalRoot: "/repo",
        leafDirectory: "/repo",
      },
    },
    {
      directory: "/repo.wt",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 2,
      authority: "current",
      topology: {
        repoID: "repo",
        canonicalRoot: "/repo",
        leafDirectory: "/repo.wt",
        parentDirectory: "/repo",
      },
    },
  ]);
  assertEquals([...summaries.leaves("/repo")].sort(), ["/repo", "/repo.wt"]);
  assertEquals(summaries.leaves("/repo.wt"), ["/repo.wt"]);
  assertEquals(summaries.leaves("/standalone"), ["/standalone"]);
});

Deno.test("resolveSessionTerminal prefers positive native terminal and retains stored finish when native terminal is absent", () => {
  assertEquals(resolveSessionTerminal(200, { terminal: 185 }), 185);
  assertEquals(resolveSessionTerminal(200, { terminal: 250 }), 250);
  assertEquals(resolveSessionTerminal(200, { terminal: 0 }), 200);
  assertEquals(resolveSessionTerminal(200, undefined), 200);
  assertEquals(resolveSessionTerminal(0, undefined), 0);
});

Deno.test("staleRetainedFinish reconciles only authoritative historical or delivered lower terminals", () => {
  const delivered = {
    parentID: "tstv1-parent",
    receipt: "msg_r",
    terminal: 100,
    runID: "run_1",
  };
  assertEquals(
    staleRetainedFinish(
      meta({ activity: { terminal: 100, terminalOrigin: "historical" } }),
      115,
    ),
    100,
  );
  assertEquals(
    staleRetainedFinish(
      meta({ activity: { terminal: 100, runID: "run_1", delivered } }),
      115,
    ),
    100,
  );
  // Unattributed lower terminal (e.g. duplicate out-of-order batch row) is not reconciled.
  assertEquals(
    staleRetainedFinish(meta({ activity: { terminal: 100 } }), 115),
    undefined,
  );
  // Higher or equal native terminal is not reconciled.
  assertEquals(
    staleRetainedFinish(
      meta({ activity: { terminal: 115, terminalOrigin: "historical" } }),
      115,
    ),
    undefined,
  );
  // Deleted session is not reconciled.
  assertEquals(
    staleRetainedFinish(
      meta({
        deleted: { at: 200, how: "provider" },
        activity: { terminal: 100, terminalOrigin: "historical" },
      }),
      115,
    ),
    undefined,
  );
});

Deno.test("shouldReconcileStalePersistedFinish distinguishes native history from live-ahead evidence", () => {
  assertEquals(
    shouldReconcileStalePersistedFinish(
      meta({ activity: { terminal: 100, terminalOrigin: "historical" } }),
      1798585276831,
    ),
    true,
  );
  for (const origin of ["live", undefined] as const) {
    assertEquals(
      shouldReconcileStalePersistedFinish(
        meta({ activity: { terminal: 100, terminalOrigin: origin } }),
        200,
      ),
      false,
    );
  }
  assertEquals(
    shouldReconcileStalePersistedFinish(meta(), 200),
    false,
  );
});

test("Finishes.reconcile lowers stale higher terminals while Finishes.observe stays monotone", async () => {
  const path = await tempDir("finishes-reconcile-");
  const db = new OtkDb(path, [finishesMigrations], { busyms: 5000 });
  const events: FinishChange[] = [];
  try {
    const finishes = new Finishes(db);
    const stop = finishes.listen((change) => events.push(change));
    try {
      finishes.observe("s", 200);
      finishes.observe("s", 150);
      assertEquals(finishes.tokens(), { s: 200 });
      assertEquals(events.length, 1);

      // Reconcile ignores >= current terminal and missing rows.
      finishes.reconcile("s", 200);
      finishes.reconcile("s", 250);
      finishes.reconcile("missing", 100);
      assertEquals(finishes.tokens(), { s: 200 });
      assertEquals(events.length, 1);

      // Reconcile lowers a stale higher row and emits reconciled: true.
      finishes.reconcile("s", 185);
      assertEquals(finishes.tokens(), { s: 185 });
      assertEquals(events.at(-1), {
        session: "s",
        time: 185,
        terminal: 185,
        reconciled: true,
      });

      assertThrows(() => finishes.reconcile("s", 0), TypeError);
      assertThrows(() => finishes.reconcile("s", -5), TypeError);
    } finally {
      stop();
    }
  } finally {
    await db.close();
  }
});
