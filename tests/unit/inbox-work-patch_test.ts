// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { EntityState, ServerFrame } from "@otk/protocol";
import { hasSessionNativeWorkPatch } from "../support/inbox-work-patch.ts";

Deno.test("inbox work must be native and target the session", () => {
  const id = "opcv2-ses_target";
  const none = { blocked: 0, working: 0, finished: 0, unseen: 0 };
  const work = { work: true, permissions: 0, questions: 0, descendants: none };
  const working: EntityState = {
    kind: "session",
    id,
    state: "working",
    previous: "none",
    counts: { ...none, working: 1 },
    evidence: { ...work, nativeRun: true },
  };
  function patch(value: EntityState): ServerFrame {
    return {
      t: "inbox.patch",
      generation: "test",
      from: 0,
      revision: 2,
      ops: [
        { op: "seen", sessionID: id, time: 1 },
        { op: "entity.upsert", value },
      ],
    };
  }

  assertEquals(hasSessionNativeWorkPatch(patch(working), id), true);
  assertEquals(hasSessionNativeWorkPatch(patch(working), "other"), false);
  assertEquals(
    hasSessionNativeWorkPatch(patch({ ...working, kind: "task" }), id),
    false,
  );
  assertEquals(
    hasSessionNativeWorkPatch(patch({ ...working, evidence: work }), id),
    false,
  );
  assertEquals(
    hasSessionNativeWorkPatch(
      patch({
        ...working,
        evidence: { ...work, work: false, nativeRun: true },
      }),
      id,
    ),
    false,
  );
  assertEquals(hasSessionNativeWorkPatch({ t: "ping" }, id), false);
});
