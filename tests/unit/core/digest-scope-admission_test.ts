// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  DigestIdentity,
  DigestPriority,
  DirtySession,
} from "@otk/harness";
import {
  admitPendingSession,
  canAdmitScopedWork,
  collectActiveScopedSessions,
  filterStillScopedSessions,
  type PendingSessionRow,
  resolveDirtyUpdated,
  selectScopedPendingRows,
  shouldAdmitScopedSession,
  shouldContinueScopedDrain,
} from "../../../core/digest/scope-admission.ts";

Deno.test("canAdmitScopedWork defers managed readers until ready and allows unmanaged readers immediately", () => {
  assertEquals(canAdmitScopedWork(true, false), false);
  assertEquals(canAdmitScopedWork(true, true), true);
  assertEquals(canAdmitScopedWork(false, false), true);
  assertEquals(canAdmitScopedWork(false, true), true);
});

Deno.test("shouldContinueScopedDrain halts immediate re-scheduling after failure, abort, empty queue, or unreadiness", () => {
  assertEquals(shouldContinueScopedDrain(false, 2, true, false), true);
  assertEquals(shouldContinueScopedDrain(true, 2, true, false), false);
  assertEquals(shouldContinueScopedDrain(false, 0, true, false), false);
  assertEquals(shouldContinueScopedDrain(false, 2, false, false), false);
  assertEquals(shouldContinueScopedDrain(false, 2, true, true), false);
});

Deno.test("collectActiveScopedSessions and filterStillScopedSessions track multi-owner scope replacement and release", () => {
  const scopes = new Map<string, readonly string[]>([
    ["view:a", ["s1", "s2"]],
    ["view:b", ["s2", "s3"]],
  ]);
  assertEquals(collectActiveScopedSessions(scopes), ["s1", "s2", "s3"]);
  assertEquals(
    filterStillScopedSessions(["s0", "s1", "s2", "s3", "s4"], scopes),
    ["s1", "s2", "s3"],
  );
  // Owner a navigates away from s1 and s2 to s4; s2 remains active via owner b.
  scopes.set("view:a", ["s4"]);
  assertEquals(collectActiveScopedSessions(scopes), ["s4", "s2", "s3"]);
  assertEquals(
    filterStillScopedSessions(["s1", "s2", "s3", "s4"], scopes),
    ["s2", "s3", "s4"],
  );
  // Releasing all owners filters out every candidate.
  scopes.delete("view:a");
  scopes.delete("view:b");
  assertEquals(collectActiveScopedSessions(scopes), []);
  assertEquals(filterStillScopedSessions(["s1", "s2"], scopes), []);
  assertEquals(filterStillScopedSessions([], scopes), []);
});

Deno.test("shouldAdmitScopedSession short-circuits isPending for missing, deleted, and non-ready rows", () => {
  let pendingCalls = 0;
  const probe = (result: boolean) => () => {
    pendingCalls++;
    return result;
  };
  assertEquals(shouldAdmitScopedSession(undefined, probe(true)), false);
  assertEquals(pendingCalls, 0);

  assertEquals(
    shouldAdmitScopedSession(
      { state: "digesting", deleted_at: 123 },
      probe(true),
    ),
    false,
  );
  assertEquals(pendingCalls, 0);

  assertEquals(
    shouldAdmitScopedSession(
      { state: "ready", deleted_at: 123 },
      probe(true),
    ),
    false,
  );
  assertEquals(pendingCalls, 0);

  assertEquals(
    shouldAdmitScopedSession(
      { state: "digesting", deleted_at: null },
      probe(false),
    ),
    true,
  );
  assertEquals(pendingCalls, 0);

  assertEquals(
    shouldAdmitScopedSession(
      { state: "unavailable", deleted_at: null },
      probe(false),
    ),
    true,
  );
  assertEquals(pendingCalls, 0);

  // Only non-deleted ready rows consult isPending lazily.
  assertEquals(
    shouldAdmitScopedSession(
      { state: "ready", deleted_at: null },
      probe(false),
    ),
    false,
  );
  assertEquals(pendingCalls, 1);

  assertEquals(
    shouldAdmitScopedSession(
      { state: "ready", deleted_at: null },
      probe(true),
    ),
    true,
  );
  assertEquals(pendingCalls, 2);
});

Deno.test("selectScopedPendingRows retains only non-deleted incomplete or pending rows", () => {
  const probed: string[] = [];
  const rows: PendingSessionRow[] = [
    {
      id: "ready-clean",
      directory: "/p",
      time_updated: 10,
      state: "ready",
      deleted_at: null,
    },
    {
      id: "ready-invalidated",
      directory: "/p",
      time_updated: 20,
      state: "ready",
      deleted_at: null,
    },
    {
      id: "digesting-row",
      directory: "/p",
      time_updated: 30,
      state: "digesting",
      deleted_at: null,
    },
    {
      id: "deleted-row",
      directory: "/p",
      time_updated: 40,
      state: "digesting",
      deleted_at: 50,
    },
  ];
  const selected = selectScopedPendingRows(rows, (id) => {
    probed.push(id);
    return id === "ready-invalidated";
  });
  assertEquals(selected.map((row) => row.id), [
    "ready-invalidated",
    "digesting-row",
  ]);
  assertEquals(probed, ["ready-clean", "ready-invalidated"]);
});

Deno.test("resolveDirtyUpdated prefers the freshest update timestamp and falls back to now", () => {
  assertEquals(
    resolveDirtyUpdated(
      { time_updated: 100 },
      { metadata: { timeUpdated: 250 } as DirtySession["metadata"] },
      999,
    ),
    250,
  );
  assertEquals(
    resolveDirtyUpdated(
      { time_updated: 300 },
      { metadata: { timeUpdated: 150 } as DirtySession["metadata"] },
      999,
    ),
    300,
  );
  assertEquals(resolveDirtyUpdated(undefined, {}, 999), 999);
  assertEquals(resolveDirtyUpdated({ time_updated: 0 }, {}, 777), 777);
});

Deno.test("admitPendingSession promotes without clobbering when not invalidated and enqueues on miss or invalidation", () => {
  const calls: string[] = [];
  let promoteResult = true;
  const scheduler = {
    promote(identity: DigestIdentity, priority: DigestPriority) {
      calls.push(`promote:${identity.sessionID}:${priority}`);
      return promoteResult;
    },
    enqueue(
      identity: DigestIdentity,
      priority: DigestPriority,
      dirty?: DirtySession,
    ) {
      calls.push(
        `enqueue:${identity.sessionID}:${priority}:${
          dirty?.messages?.join(",") ?? "none"
        }`,
      );
    },
  };
  const identity: DigestIdentity = {
    provider: "test-provider",
    sessionID: "s1",
    directory: "/p",
    updated: 100,
  };
  const dirty: DirtySession = {
    sessionID: "s1",
    revision: 2,
    reason: "messages",
    messages: ["m1"],
  };

  // Already queued & not invalidated -> promote only, never enqueue.
  promoteResult = true;
  admitPendingSession(scheduler, identity, "background", false, dirty);
  assertEquals(calls, ["promote:s1:background"]);

  // Absent & not invalidated -> promote misses, falls back to enqueue.
  calls.length = 0;
  promoteResult = false;
  admitPendingSession(scheduler, identity, "background", false);
  assertEquals(calls, ["promote:s1:background", "enqueue:s1:background:none"]);

  // Invalidated -> always enqueues with dirty payload without short-circuiting on promote.
  calls.length = 0;
  promoteResult = true;
  admitPendingSession(scheduler, identity, "background", true, dirty);
  assertEquals(calls, ["enqueue:s1:background:m1"]);
});
