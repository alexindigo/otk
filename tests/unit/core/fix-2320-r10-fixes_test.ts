// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  entityKey,
  type IndexMetadata,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { sessionFactToMetadata } from "../../../core/reports/bridge.ts";
import type { SessionID } from "@otk/contract";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { test } from "../../support/resources.ts";

const emptyAttention = {
  permissions: 0,
  questions: 0,
  childPermissions: 0,
  childQuestions: 0,
};

function row(
  id: string,
  directory: string,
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
    timeUpdated: 10,
    attention: emptyAttention,
    ...extra,
  };
}

function openInbox(path: string) {
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const clock = new ManualClock();
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    clock,
  );
  return { db, stores, index, clock, feature };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

test("2.320-r10: attended task:* entities publish connection-wide on frame 0 and clear cleanly to none without sticking yellow", async () => {
  const path = await fixture();
  const { db, stores, index, feature } = openInbox(path);
  const awayScope = { epoch: 1, directory: "/away", crumbs: [], rows: [] };
  const localScope = { epoch: 1, directory: "/repo", crumbs: [], rows: [] };
  const awayView = feature.open(() => awayScope, "away", () => new Set());
  const localView = feature.open(() => localScope, "local", () => new Set());
  const awayFrames: ServerFrame[] = [];
  const localFrames: ServerFrame[] = [];
  const stopAway = awayView.listen((frame) => awayFrames.push(frame));
  const stopLocal = localView.listen((frame) => localFrames.push(frame));
  try {
    const attended = stores.tasks.create("/repo", "Main", ["s-main"]);
    const quiet = stores.tasks.create("/repo", "Quiet", ["s-quiet"]);
    const attendedKey = entityKey("task", taskEntityID("task", attended.id));
    const quietKey = entityKey("task", taskEntityID("task", quiet.id));

    index.reset([
      row("s-main", "/repo", { activity: { terminal: 100 } }),
      row("s-quiet", "/repo"),
    ]);
    await settle();

    // Frame 0 baseline on /away already carries the attended /repo task lamp,
    // while omitting the quiet ("none") task on /repo.
    const awaySnap = await awayView.snapshot!();
    assertEquals(
      awaySnap?.t === "inbox.snapshot" &&
        awaySnap.inbox.entities?.[attendedKey]?.state,
      "finished",
    );
    assertEquals(
      awaySnap?.t === "inbox.snapshot" && awaySnap.inbox.entities?.[quietKey],
      undefined,
    );
    const localSnap = await localView.snapshot!();
    assertEquals(
      localSnap?.t === "inbox.snapshot" &&
        localSnap.inbox.entities?.[attendedKey]?.state,
      "finished",
    );

    awayFrames.length = 0;
    localFrames.length = 0;

    // Acknowledging s-main clears attendedKey back to "none":
    // - /away receives entity.remove so its cached tab never sticks yellow.
    // - /repo receives entity.upsert with state="none".
    stores.seen.acknowledge("alice", "s-main", 100);
    await settle();

    const awayOps = awayFrames.flatMap((f) =>
      f.t === "inbox.patch" ? f.ops : []
    );
    const localOps = localFrames.flatMap((f) =>
      f.t === "inbox.patch" ? f.ops : []
    );
    assertEquals(
      awayOps.some((op) => op.op === "entity.remove" && op.key === attendedKey),
      true,
      "cleared remote attended task must emit entity.remove to /away",
    );
    assertEquals(
      localOps.some((op) =>
        op.op === "entity.upsert" && op.value.kind === "task" &&
        op.value.id === taskEntityID("task", attended.id) &&
        op.value.state === "none"
      ),
      true,
      "cleared local task must emit state=none upsert to /repo",
    );

    // Live transition from "none" -> "finished" on /repo reaches /away via live patch.
    awayFrames.length = 0;
    index.upsert(row("s-quiet", "/repo", { activity: { terminal: 200 } }));
    await settle();
    const liveOps = awayFrames.flatMap((f) =>
      f.t === "inbox.patch" ? f.ops : []
    );
    assertEquals(
      liveOps.some((op) =>
        op.op === "entity.upsert" && op.value.kind === "task" &&
        op.value.id === taskEntityID("task", quiet.id) &&
        op.value.state === "finished"
      ),
      true,
      "newly attended task on /repo must reach /away via live inbox.patch",
    );

    // Closing the attended task removes it from /away connection-wide publication.
    awayFrames.length = 0;
    stores.tasks.close(quiet.id);
    await settle();
    const closeOps = awayFrames.flatMap((f) =>
      f.t === "inbox.patch" ? f.ops : []
    );
    assertEquals(
      closeOps.some((op) => op.op === "entity.remove" && op.key === quietKey),
      true,
      "closing an attended task must retire its connection-wide task entity",
    );
  } finally {
    stopAway();
    stopLocal();
    awayView.close?.();
    localView.close?.();
    feature.close();
    await db.close();
  }
});

test("2.320-r10: #listedTasks includes tasks on secondary repository worktree leaves for canonical project views", async () => {
  const path = await fixture();
  const { db, stores, index, feature } = openInbox(path);
  const view = feature.open(
    () => ({ epoch: 1, directory: "/repo", crumbs: [], rows: [] }),
    "canonical",
    () => new Set(),
  );
  try {
    feature.summaries.authority("current");
    feature.summaries.seed([
      {
        directory: "/repo",
        hasSessions: true,
        sessionCount: 0,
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
        lastActivity: 10,
        authority: "current",
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/repo.wt",
          parentDirectory: "/repo",
        },
      },
    ]);
    const wtTask = stores.tasks.create("/repo.wt", "Worktree Task", ["s-wt"]);
    const wtKey = entityKey("task", taskEntityID("task", wtTask.id));
    index.reset([row("s-wt", "/repo.wt")]);
    await settle();

    // Even when state === "none", canonical /repo view must list /repo.wt's task.
    const snap = await view.snapshot!();
    assertEquals(
      snap?.t === "inbox.snapshot" && snap.inbox.entities?.[wtKey]?.state,
      "none",
    );
  } finally {
    view.close?.();
    feature.close();
    await db.close();
  }
});

test("2.320-r10: authoritative native qualifying-idle terminal beats stale higher session_finishes and reconciles otk.db", async () => {
  const path = await fixture();
  const staleTerminal = 1796801262536;
  const authoritativeTerminal = 1796801262521;

  // Direct SessionSupervision proof: delivered failed child with stale +15ms finish.
  const supervision = new SessionSupervision();
  const deliveredChild = row("tstv1-child", "/repo", {
    parentID: "tstv1-parent",
    activity: {
      terminal: authoritativeTerminal,
      outcome: "failed",
      runID: "msg_run1",
      terminalOrigin: "historical",
      delivered: {
        parentID: "tstv1-parent",
        receipt: "msg_receipt1",
        terminal: authoritativeTerminal,
        runID: "msg_run1",
      },
    },
  });
  const verdict = supervision.session(deliveredChild, 0, staleTerminal);
  assertEquals(verdict.terminal, authoritativeTerminal);
  assertEquals(verdict.unseen, false);
  assertEquals(verdict.state, "none");
  assertEquals(verdict.outcome, "failed");

  // Unhydrated row without native terminal keeps retainedTerminal.
  const unhydrated = row("tstv1-unhydrated", "/repo");
  const retainedVerdict = supervision.session(unhydrated, 0, staleTerminal);
  assertEquals(retainedVerdict.terminal, staleTerminal);
  assertEquals(retainedVerdict.unseen, true);
  assertEquals(retainedVerdict.state, "finishedUnseen");

  // Full InboxFeature + SQLite proof: stale double-idle row in session_finishes
  // does not turn project:* or task:* yellow and reconciles to authoritativeTerminal.
  const first = openInbox(path);
  try {
    const task = first.stores.tasks.create("/repo", "Main", [
      "tstv1-parent",
    ]);
    first.stores.finishes.observe("tstv1-child", staleTerminal);
    assertEquals(
      first.stores.finishes.tokens()["tstv1-child"],
      staleTerminal,
    );

    first.index.reset([
      row("tstv1-parent", "/repo"),
      deliveredChild,
    ]);
    await settle();

    assertEquals(
      first.feature.states.get(entityKey("session", "tstv1-child"))?.state,
      "none",
    );
    assertEquals(
      first.feature.states.get(entityKey("session", "tstv1-child"))
        ?.outcome,
      "failed",
    );
    assertEquals(
      first.feature.states.get(entityKey("project", "/repo"))?.state,
      "none",
    );
    assertEquals(
      first.feature.states.get(
        entityKey("task", taskEntityID("task", task.id)),
      )?.state,
      "none",
    );
    assertEquals(
      first.stores.finishes.tokens()["tstv1-child"],
      authoritativeTerminal,
      "stale higher session_finishes.terminal must reconcile to authoritative native terminal",
    );
  } finally {
    first.feature.close();
    await first.db.close();
  }

  // Persisted across reopen: reconciled token survives restart.
  const reopened = openInbox(path);
  try {
    assertEquals(
      reopened.stores.finishes.tokens()["tstv1-child"],
      authoritativeTerminal,
    );
  } finally {
    reopened.feature.close();
    await reopened.db.close();
  }
});

for (const seen of [false, true]) {
  for (const opened of [false, true]) {
    test(`2.418: historical native root corrects bogus shell finish without changing Seen/opened (${seen}/${opened})`, async () => {
      const path = await fixture();
      const id = "tstv1-root";
      const nativeTerminal = 1798585000000;
      const first = openInbox(path);
      try {
        first.stores.finishes.observe(id, 1798585276831);
        if (seen) first.stores.seen.acknowledge("alice", id, nativeTerminal);
        first.stores.seen.setOpened("alice", id, opened);
        const marks = first.db.connection.prepare(
          "SELECT * FROM session_seen ORDER BY user,session",
        ).all();
        const native = sessionFactToMetadata({
          id: id as SessionID,
          workspace: { kind: "directory", path: "/repo" },
          updated: nativeTerminal,
          activity: {
            session: id as SessionID,
            state: "idle",
            terminal: { terminal: nativeTerminal, origin: "historical" },
          },
        });
        first.index.reset([native]);
        await settle();
        assertEquals(first.stores.finishes.tokens()[id], nativeTerminal);
        assertEquals(
          first.feature.states.get(entityKey("session", id))?.state,
          seen ? "none" : "finished",
        );
        assertEquals(
          first.db.connection.prepare(
            "SELECT * FROM session_seen ORDER BY user,session",
          ).all(),
          marks,
          "Native correction must not acknowledge a genuine unseen finish or close a user-opened session",
        );
      } finally {
        first.feature.close();
        await first.db.close();
      }
      const reopened = openInbox(path);
      try {
        assertEquals(reopened.stores.finishes.tokens()[id], nativeTerminal);
        assertEquals(
          reopened.stores.seen.openedAmong("alice", [id]),
          opened ? [id] : [],
        );
        assertEquals(
          reopened.stores.seen.tokens().find((mark) =>
            mark.user === "alice" && mark.session === id
          )?.time ?? 0,
          seen ? nativeTerminal : 0,
        );
      } finally {
        reopened.feature.close();
        await reopened.db.close();
      }
    });
  }
}
