// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Activity, Message, Part } from "@otk/protocol";
import {
  boundaryActivity,
  boundaryKey,
  boundaryView,
  currentCompaction,
  sessionBoundary,
} from "../mod.ts";

const activity: Activity = {
  kindLabel: "Notice",
  title: "Opaque producer title",
  layout: "boundary",
  category: "record",
  tone: "normal",
};
const part: Part = { kind: "external", name: "notice", id: "part", activity };
const context: Message = {
  id: "message",
  role: "context",
  sessionID: "session",
  time: { created: 1 },
  parts: [{ kind: "meta", id: "meta" }, part],
};

Deno.test("only producer-declared external boundary parts in context form session boundaries", () => {
  assertEquals(boundaryActivity(part), activity);
  assertEquals(boundaryKey(part), "part");
  assertEquals(sessionBoundary(context), { part, key: "part" });
  assertEquals(sessionBoundary({ ...context, parts: [] }), undefined);
  for (const direction of [undefined, "outgoing"] as const) {
    const row: Part = {
      ...part,
      activity: { ...activity, direction, layout: "row" },
    };
    assertEquals(boundaryActivity(row), undefined);
    assertEquals(sessionBoundary({ ...context, parts: [row] }), undefined);
  }
  assertEquals(sessionBoundary({ ...context, role: "user" }), undefined);
  assertEquals(
    sessionBoundary({
      ...context,
      role: "assistant",
      agent: "build",
      cost: 0,
      interrupted: false,
      model: { provider: "test", model: "test" },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    }),
    undefined,
  );
});

function compaction(
  id: string,
  native: string,
  state: string,
  options: Partial<Activity> = {},
): Message {
  return {
    ...context,
    id,
    time: { created: state === "running" ? 10 : 20 },
    parts: [{
      kind: "external",
      id,
      name: native,
      content: state === "completed" || undefined,
      activity: {
        ...activity,
        category: "compaction",
        boundary: { key: "producer-key" },
        state: {
          key: state,
          label: state,
          facts: {
            active: state === "running",
            terminal: state !== "running" && state !== "queued",
          },
        },
        ...options,
      },
    }],
  };
}

Deno.test("boundary view follows typed lifecycle, not native name or title", () => {
  for (
    const native of ["opencode-v1/compaction-summary", "opencode-v2/compaction"]
  ) {
    const marker = compaction("marker", native, "running");
    const body: NonNullable<Activity["body"]> = [{
      b: "paragraph",
      inline: [{ i: "text", text: "retained summary" }],
    }];
    const done = compaction("done", native, "completed", {
      title: "New producer title",
      detail: "775.5K to 6.7K tokens",
      body,
    });
    assertEquals(
      boundaryView([marker], { live: true, current: true })?.since,
      10,
    );
    assertEquals(
      boundaryView([marker], { live: true, current: true })?.phase,
      "live",
    );
    for (const current of [true, false]) {
      assertEquals(boundaryView([marker, done], { live: false, current }), {
        key: "marker",
        current,
        phase: "done",
        compaction: true,
        title: "New producer title",
        detail: "775.5K to 6.7K tokens",
        time: 20,
        summary: body,
        part: done.parts[0],
      });
    }
    for (const state of ["cancelled", "interrupted", "failed"]) {
      const failed = state === "failed";
      const ended = compaction("ended", native, state, {
        tone: failed ? "error" : "normal",
        detail: failed ? "Provider unavailable" : undefined,
        body,
      });
      const view = boundaryView([marker, ended], {
        live: false,
        current: true,
      });
      assertEquals(view?.phase, failed ? "failed" : "ended");
      assertEquals(view?.summary, undefined);
      assertEquals(view?.detail, failed ? "Provider unavailable" : undefined);
    }
  }
  assertEquals(
    boundaryView([context], { live: false, current: true })?.phase,
    "notice",
  );
  assertEquals(
    boundaryView([context], { live: false, current: true })?.current,
    false,
  );
});

Deno.test("newest projected compaction ignores a later move and unpaged history", () => {
  const first = compaction("first", "opencode-v2/compaction", "completed");
  const marker = compaction("marker", "opencode-v1/compaction", "running");
  const second = compaction(
    "second",
    "opencode-v1/compaction-summary",
    "completed",
  );
  const records = new Map(
    [first, marker, second, context].map((m) => [m.id, m]),
  );
  const boundaries = {
    first: ["first"],
    marker: ["marker", "second"],
    message: ["message"],
  };
  for (const keys of [["first", "marker", "message"], ["marker", "message"]]) {
    assertEquals(
      currentCompaction(keys, boundaries, (id) => records.get(id)),
      "marker",
    );
  }
  assertEquals(
    currentCompaction(["message"], boundaries, (id) => records.get(id)),
    undefined,
  );
});
