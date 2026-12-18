// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type RememberedRequests,
  RequestTracker,
  trackedOperationReport,
} from "../mod.ts";

const bookkeepingCases = [
  ["sessions.seen", { sessionID: "tstv1-a", terminal: 0 }],
  ["sessions.opened", { sessionID: "tstv1-a", opened: true }],
  ["projects.visit", { directory: "/p", active: true }],
  ["tasks.open", { id: "task-1" }],
  ["tasks.promote", { sessionID: "tstv1-a", name: "Session" }],
  ["frecency.bump", { sessionID: "tstv1-a", path: "src/a.ts" }],
  ["sessions.acknowledgeMissing", { sessionID: "tstv1-a" }],
  ["layout.project", { sidecarId: "local", directory: "/p", collapsed: true }],
  [
    "layout.tree",
    { sidecarId: "local", kind: "task", id: "task-1", collapsed: true },
  ],
  ["layout.location", { sidecarId: "local", directory: "/p" }],
] as const;

Deno.test("2.322: dismissing any failed mutation prevents re-toasting across reload and refused reconciliation", () => {
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
  const owner = "tstv1-one";
  for (
    const [method, params] of [
      ["session.rename", { sessionID: owner, title: "Renamed" }],
      ["tasks.close", { id: "task-1" }],
      ["projects.inactive", { directory: "/p", inactive: true }],
    ] as const
  ) {
    const tracker = new RequestTracker({ send() {} });
    tracker.connect(window, 64);
    const op = tracker.capture(method, params, { owner });
    const error = {
      code: "session.missing",
      retry: "none" as const,
      diagnosticID: `diag-${method}`,
    };
    tracker.receive({
      t: "request.result",
      ref: op.state.ref,
      seq: 1,
      outcome: { ok: false, error },
    });

    const notice = trackedOperationReport(op.state, tracker, "local");
    assertEquals(notice?.kind, "failure", `${method} should report a failure`);
    assertEquals(
      typeof notice?.dismiss,
      "function",
      `${method} must wire dismiss to RequestTracker.dismissFeedback`,
    );

    notice!.dismiss!();
    assertEquals(
      trackedOperationReport(op.state, tracker, "local"),
      undefined,
      `${method} must not project a report after dismissal`,
    );
    assertEquals(
      tracker.operations(owner),
      [],
      `${method} dismissed settled failure must be retired from #pending`,
    );

    const reload = new RequestTracker({ send() {}, reconcileStorage: true });
    reload.restore(JSON.parse(JSON.stringify(tracker.snapshot())));
    reload.connect(window, 64);
    const reports: unknown[] = [];
    reload.observeOperations((state) => {
      const report = trackedOperationReport(state, reload, "local");
      if (report) reports.push(report);
    });
    reload.storageOwner("local").reconcile(
      () => ({ state: "refused" }),
      "local",
    );
    assertEquals(reports, [], `${method} must never re-toast after reload`);
    assertEquals(reload.operations(owner), []);
    tracker.stop();
    reload.stop();
  }
});

Deno.test("2.322: undismissed recovery-free settled failures are excluded from snapshot and dropped on refused reconciliation", () => {
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
  const tracker = new RequestTracker({ send() {} });
  tracker.connect(window, 64);
  const rename = tracker.capture(
    "session.rename",
    { sessionID: "tstv1-one", title: "Gone" },
    { owner: "tstv1-one" },
  );
  const error = {
    code: "session.missing",
    retry: "none" as const,
    diagnosticID: "stale-rename",
  };
  tracker.receive({
    t: "request.result",
    ref: rename.state.ref,
    seq: 1,
    outcome: { ok: false, error },
  });

  const snap = tracker.snapshot() as { operations: unknown[] };
  assertEquals(
    snap.operations,
    [],
    "recovery-free settled failure must not be checkpointed into snapshot()",
  );

  // Even a legacy reload checkpoint or localStorage bookmark containing an old
  // recovery-free operation must be dropped on refused reconciliation without
  // re-publishing a zombie toast.
  const legacyCheckpoint = {
    server: "",
    clientID: tracker.clientID,
    operations: [{
      state: { ...rename.state, phase: "failed" as const, error },
      params: undefined,
      principal: undefined,
      submitted: true,
    }],
  };
  const bookmark: RememberedRequests = {
    version: 1,
    server: "",
    clientID: tracker.clientID,
    operations: [{
      ref: { ...rename.state.ref },
      method: "session.rename",
      owner: "tstv1-one",
      seq: 0,
      phase: "sending",
    }],
  };
  for (
    const reload of [
      (() => {
        const next = new RequestTracker({ send() {}, reconcileStorage: true });
        next.restore(legacyCheckpoint);
        return next;
      })(),
      new RequestTracker({
        send() {},
        reconcileStorage: true,
        storage: { load: () => bookmark, save() {} },
      }),
    ]
  ) {
    const reports: unknown[] = [];
    reload.observeOperations((state) => {
      reports.push(state);
    });
    reload.connect(window, 64);
    reload.storageOwner("local").reconcile(
      () => ({ state: "refused" }),
      "local",
    );
    assertEquals(
      reports,
      [],
      "refused reconciliation must not re-publish recovery-free failures",
    );
    assertEquals(reload.operations(), []);
    reload.stop();
  }
  tracker.stop();
});

Deno.test("2.322: all 10 presentation=bookkeeping RPCs skip reload custody and never stay in #pending on failure", () => {
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
  for (const [method, params] of bookkeepingCases) {
    const saved: RememberedRequests[] = [];
    const tracker = new RequestTracker({
      send() {},
      storage: { load: () => undefined, save: (value) => saved.push(value) },
    });
    tracker.connect(window, 64);
    const op = tracker.capture(method, params, { owner: "tstv1-a" });

    assertEquals(saved, [], `${method} must not write RememberedRequests`);
    assertEquals(
      (tracker.snapshot() as { operations: unknown[] }).operations,
      [],
      `${method} must not enter snapshot() reload custody`,
    );

    // Legacy bookmark / checkpoint carrying a bookkeeping RPC must be ignored.
    const legacyBookmark: RememberedRequests = {
      version: 1,
      server: "",
      clientID: tracker.clientID,
      operations: [{
        ref: { ...op.state.ref },
        method,
        owner: "tstv1-a",
        seq: 0,
        phase: "sending",
      }],
    };
    const fromStorage = new RequestTracker({
      send() {},
      storage: { load: () => legacyBookmark, save() {} },
    });
    assertEquals(
      fromStorage.operations(),
      [],
      `${method} must not restore from RememberedRequests`,
    );
    fromStorage.stop();

    const fromCheckpoint = new RequestTracker({ send() {} });
    fromCheckpoint.restore({
      server: "",
      clientID: tracker.clientID,
      operations: [{
        state: op.state,
        params,
        principal: undefined,
        submitted: true,
      }],
    });
    assertEquals(
      fromCheckpoint.operations(),
      [],
      `${method} must not restore from reload checkpoint`,
    );
    fromCheckpoint.stop();

    // Terminal failure must remove the bookkeeping operation from #pending.
    tracker.receive({
      t: "request.result",
      ref: op.state.ref,
      seq: 1,
      outcome: {
        ok: false,
        error: {
          code: "session.missing",
          retry: "none",
          diagnosticID: `bk-${method}`,
        },
      },
    });
    assertEquals(
      tracker.operations(),
      [],
      `${method} must be deleted from #pending on failure`,
    );
    tracker.stop();
  }
});
