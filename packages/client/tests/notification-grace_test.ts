// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { IndexEntry } from "@otk/protocol";
import {
  EntityStates,
  PERMISSION_GRACE_MS,
} from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { NotificationTriggers } from "../notification-triggers.ts";
function fixture() {
  const clock = new ManualClock();
  let revision = 0;
  let current: IndexEntry;
  const states = new EntityStates(new SessionSupervision(), {
    getMetadata: () => current,
    ancestors: () => [],
    descendants: (id) => new Set([id]),
  }, (upserts) => {
    const evidence = upserts.find((v) => v.kind === "session")?.evidence;
    if (!evidence) return;
    const keys = evidence.requests?.permissions.map((r) => r.id) ?? [];
    const entry: IndexEntry = {
      ...current,
      attention: {
        ...current.attention,
        permissions: keys.length,
        questions: evidence.questions,
      },
      activity: { ...current.activity, permissions: { keys, fresh: true } },
    };
    trigger.receive(
      "a",
      revision
        ? { t: "index.patch", rev: ++revision, ops: [{ op: "upsert", entry }] }
        : { t: "index.snapshot", rev: ++revision, entries: [entry] },
    );
  }, clock);
  const notes: string[] = [], requests: (string | undefined)[] = [];
  const quiet: boolean[] = [];
  const removed: string[] = [];
  const trigger: NotificationTriggers = Reflect.construct(
    NotificationTriggers,
    [
      (note: { kind: string; dismissalKey?: string }, previous?: unknown) => {
        notes.push(note.kind);
        requests.push(note.dismissalKey);
        quiet.push(!!previous);
      },
      (id: string) => removed.push(id),
      undefined,
      undefined,
      undefined,
    ],
  );
  const send = (keys: string[], questions = 0) => {
    current = {
      id: "s",
      title: "Session",
      directory: "/p",
      projectID: "p",
      timeCreated: 1,
      timeUpdated: 1,
      archived: false,
      status: "busy",
      digest: { state: "digesting", revision: 0, turns: {} },
      attention: {
        permissions: keys.length,
        questions,
        childPermissions: 0,
        childQuestions: 0,
      },
      activity: {
        permissions: { keys, fresh: true },
        inputs: {
          keys: Array.from({ length: questions }, (_, n) => `q-${n}`),
          fresh: true,
        },
      },
    };
    states.session(current, 0);
  };
  const tick = (ms: number) => clock.advanceTo(clock.now() + ms);
  send([]);
  return {
    notes,
    requests,
    quiet,
    removed,
    send,
    tick,
    stop: () => {
      trigger.reset("a");
      states.close();
    },
  };
}
Deno.test("WP5 auto-approved permission produces no notification", () => {
  const f = fixture();
  try {
    f.send(["p"]);
    f.tick(200);
    f.send([]);
    f.tick(PERMISSION_GRACE_MS);
    assertEquals(f.notes, []);
  } finally {
    f.stop();
  }
});
Deno.test("WP5 held permission borrows arrival deadline and notifies once", () => {
  const f = fixture();
  try {
    f.send(["p"]);
    f.tick(300);
    f.send(["p"]);
    f.tick(PERMISSION_GRACE_MS - 300 - 1);
    assertEquals(f.notes, []);
    f.tick(1);
    assertEquals(f.notes, ["permission"]);
    assertEquals(f.requests, ["permission/p"]);
    f.send(["p"]);
    f.tick(1000);
    assertEquals(f.notes, ["permission"]);
  } finally {
    f.stop();
  }
});
Deno.test("WP5 question notification is immediate", () => {
  const f = fixture();
  try {
    f.send([], 1);
    assertEquals(f.notes, ["question"]);
  } finally {
    f.stop();
  }
});
Deno.test("WP5 question remains immediate alongside a permission arrival", () => {
  const f = fixture();
  try {
    f.send(["p"], 1);
    assertEquals(f.notes, ["question"]);
  } finally {
    f.stop();
  }
});
Deno.test("WP5 rapid replacement cannot postpone a surviving request", () => {
  const f = fixture();
  try {
    f.send(["survives", "short"]);
    f.tick(300);
    f.send(["survives", "replacement"]);
    f.tick(PERMISSION_GRACE_MS - 300 - 1);
    assertEquals(f.notes, []);
    f.tick(1);
    assertEquals(f.notes, ["permission"]);
    f.tick(300);
    assertEquals(f.notes, ["permission", "permission"]);
    assertEquals(f.requests, ["permission/survives", "permission/replacement"]);
  } finally {
    f.stop();
  }
});
Deno.test("WP5 settlement restores remaining eligible request facts without another fresh alert", () => {
  const f = fixture();
  try {
    f.send(["p", "q"]);
    f.tick(PERMISSION_GRACE_MS);
    assertEquals(f.requests, ["permission/p", "permission/q"]);
    // Content settlement may arrive before the index count changes. The note
    // must no longer offer an action for q while the already-alerted p remains.
    f.send(["p"]);
    assertEquals(f.requests, ["permission/p", "permission/q", "permission/p"]);
    assertEquals(f.quiet, [false, false, true]);
    f.send([]);
    assertEquals(f.removed, ["a/s"]);
  } finally {
    f.stop();
  }
});
