// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { EntityState, ServerFrame } from "@otk/protocol";
import { hasSessionWork } from "../support/inbox-work-patch.ts";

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

function entityFrame(
  value: EntityState,
  baseline?: true,
): ServerFrame {
  return {
    t: "inbox.entities",
    generation: "test",
    entityRevision: 2,
    ...(baseline ? { baseline } : { live: true as const }),
    entities: { [`${value.kind}:${value.id}`]: value },
  };
}

const envelopes: Record<string, (value: EntityState) => ServerFrame> = {
  "inbox.entities (live)": (value) => entityFrame(value),
  "inbox.entities (baseline)": (value) => entityFrame(value, true),
  "inbox.snapshot": (value) => ({
    t: "inbox.snapshot",
    generation: "test",
    revision: 2,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: { [`${value.kind}:${value.id}`]: value },
    },
  }),
};

for (const [envelope, wrap] of Object.entries(envelopes)) {
  Deno.test(`${envelope}: session work and native execution`, () => {
    function expectModes(
      label: string,
      entity: EntityState,
      hold: boolean,
      witness: boolean,
    ) {
      const frame = wrap(entity);
      assertEquals(hasSessionWork(frame, id, "work"), hold, `${label}: work`);
      assertEquals(
        hasSessionWork(frame, id, "native-run"),
        witness,
        `${label}: native-run`,
      );
    }

    expectModes("native execution", working, true, true);
    expectModes("other session", { ...working, id: "other" }, false, false);
    expectModes("task", { ...working, kind: "task" }, false, false);
    expectModes("ordinary work", { ...working, evidence: work }, true, false);
    expectModes(
      "continuation",
      { ...working, evidence: { ...work, continuation: true } },
      true,
      false,
    );
    expectModes(
      "idle",
      { kind: "session", id, state: "none", previous: "none", counts: none },
      false,
      false,
    );
    expectModes(
      "native-run flag without work",
      { ...working, evidence: { ...work, work: false, nativeRun: true } },
      false,
      false,
    );
  });
}

Deno.test("unrelated frames do not publish session work", () => {
  assertEquals(hasSessionWork({ t: "ping" }, id, "work"), false);
  assertEquals(hasSessionWork({ t: "ping" }, id, "native-run"), false);
  assertEquals(
    hasSessionWork(
      {
        t: "inbox.patch",
        generation: "test",
        from: 0,
        revision: 1,
        ops: [{ op: "seen", sessionID: id, time: 1 }],
      },
      id,
      "work",
    ),
    false,
  );
});
