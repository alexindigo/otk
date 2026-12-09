// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import {
  type HydrationPage,
  HydrationParamsError,
  hydrationRowKey,
  hydrationScopeKey,
  hydrationSummaryIsAfterCut,
  parseAttentionWatermark,
  parseHydrationCheck,
  parseHydrationScope,
} from "../mod.ts";

const summaryCut: HydrationPage["asOf"] = {
  inbox: { generation: "current", revision: 20 },
  indexRevision: 30,
  summary: 10,
};

Deno.test("a live summary after the page cut wins only in the same generation", () => {
  assertEquals(
    hydrationSummaryIsAfterCut(
      { generation: "current", revision: 11 },
      summaryCut,
    ),
    true,
  );
  assertEquals(
    hydrationSummaryIsAfterCut(
      { generation: "retired", revision: 99 },
      summaryCut,
    ),
    false,
  );
});

Deno.test("a live summary at or before the page cut is not reapplied", () => {
  for (const revision of [10, 9]) {
    assertEquals(
      hydrationSummaryIsAfterCut(
        { generation: "current", revision },
        summaryCut,
      ),
      false,
    );
  }
});

Deno.test("hydration parses all five scopes without rewriting owner keys", () => {
  const project = " /checkout/../project ";
  const task = "task:key";
  const cursor = " opaque + cursor/ ";
  const input = {
    scopes: [
      {
        scope: { project, kind: "projectTasks", extra: true },
        validator: "v1",
      },
      { scope: { task, kind: "taskSessions" }, ignored: true },
      { scope: { kind: "programsAndProjects", project } },
      { scope: { n: 500, project, kind: "recentSessions" } },
      { scope: { size: 1, cursor, project, kind: "tasksPage" } },
    ],
    ignored: true,
  };
  assertEquals(parseHydrationCheck(input), {
    scopes: [
      { scope: { kind: "projectTasks", project }, validator: "v1" },
      { scope: { kind: "taskSessions", task } },
      { scope: { kind: "programsAndProjects" } },
      { scope: { kind: "recentSessions", project, n: 500 } },
      { scope: { kind: "tasksPage", project, cursor, size: 1 } },
    ],
  });
});

Deno.test("hydration descriptor keys use only parsed fields in fixed order", () => {
  const first = { kind: "tasksPage", project: "/p", size: 50 };
  const key = hydrationScopeKey(parseHydrationScope(first));
  assertEquals(
    hydrationScopeKey(parseHydrationScope({
      size: 50,
      project: "/p",
      kind: "tasksPage",
      cursor: undefined,
      ignored: true,
    })),
    key,
  );
  assertNotEquals(
    hydrationScopeKey(parseHydrationScope({ ...first, cursor: "next" })),
    key,
  );
  assertNotEquals(
    hydrationScopeKey(parseHydrationScope({ ...first, size: 51 })),
    key,
  );
  assertNotEquals(
    hydrationScopeKey({ kind: "recentSessions", project: "/p", n: 1 }),
    hydrationScopeKey({ kind: "recentSessions", project: "/p", n: 2 }),
  );
});

Deno.test("hydration row keys separate entity kind and instance", () => {
  const key = hydrationRowKey({ kind: "task", instance: null, id: "same" });
  assertNotEquals(
    hydrationRowKey({ kind: "project", instance: null, id: "same" }),
    key,
  );
  assertNotEquals(
    hydrationRowKey({ kind: "task", instance: "null", id: "same" }),
    key,
  );
});

Deno.test("hydration.check accepts 50 scopes but rejects 51 as invalid params", () => {
  const scopes = Array.from({ length: 50 }, (_, i) => ({
    scope: { kind: "projectTasks" as const, project: `/project/${i}` },
  }));
  assertEquals(parseHydrationCheck({ scopes }), { scopes });
  assertEquals(parseHydrationCheck({ scopes: [] }), { scopes: [] });
  const error = assertThrows(
    () => parseHydrationCheck({ scopes: [...scopes, scopes[0]] }),
    HydrationParamsError,
  );
  assertEquals(error.code, "params");
});

Deno.test("hydration rejects invalid request and descriptor syntax", () => {
  const scope = { kind: "programsAndProjects" };
  for (
    const input of [
      null,
      {},
      { scopes: null },
      { scopes: [null] },
      { scopes: [{}] },
      { scopes: [{ scope: [], validator: "v1" }] },
      { scopes: [{ scope, validator: 1 }] },
      { scopes: [{ scope: { kind: "unknown" } }] },
      { scopes: [{ scope: { kind: "taskSessions", task: "" } }] },
      { scopes: [{ scope: { kind: "projectTasks", project: 1 } }] },
      {
        scopes: [{
          scope: { kind: "tasksPage", project: "/p", size: 1, cursor: null },
        }],
      },
    ]
  ) {
    assertThrows(() => parseHydrationCheck(input), HydrationParamsError);
  }
});

Deno.test("hydration sizes must be whole numbers from 1 to 500", () => {
  const recent = { kind: "recentSessions", project: "/p" } as const;
  const tasks = { kind: "tasksPage", project: "/p" } as const;
  for (const value of [1, 500]) {
    assertEquals(parseHydrationScope({ ...recent, n: value }), {
      ...recent,
      n: value,
    });
    assertEquals(parseHydrationScope({ ...tasks, size: value }), {
      ...tasks,
      size: value,
    });
  }
  for (const value of [undefined, 0, 1.5, 501, "1", NaN, Infinity]) {
    assertThrows(
      () => parseHydrationScope({ ...recent, n: value }),
      HydrationParamsError,
    );
    assertThrows(
      () => parseHydrationScope({ ...tasks, size: value }),
      HydrationParamsError,
    );
  }
});

Deno.test("hydration lease watermark is optional nonnegative safe Unix milliseconds", () => {
  for (
    const value of [undefined, 0, 1_800_000_000_000, Number.MAX_SAFE_INTEGER]
  ) {
    assertEquals(parseAttentionWatermark(value), value);
  }
  for (
    const value of [
      null,
      "0",
      -1,
      0.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]
  ) {
    assertThrows(() => parseAttentionWatermark(value), HydrationParamsError);
  }
});
