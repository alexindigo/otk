// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";

test("harness.native-readiness-evidence", {
  tag: ["@harness", "@isolated"],
}, async ({ isolatedState: state }) => {
  const controller = state.controller;
  const stack = controller.info!;
  const log = await readFile(join(controller.root, "native-startup.jsonl"));
  const completed = log.toString().trim().split("\n").map((row) =>
    JSON.parse(row)
  ).filter((row) => row.status === "ok");
  expect(
    completed.every((row) =>
      row.version === stack.version && row.pid === stack.pids[1] &&
      Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0
    ),
  ).toBe(true);
  const startup = completed.filter((row) => row.directory !== state.directory);
  const phases = startup.map((row) => row.phase);
  expect(phases.slice(0, 3)).toEqual(["spawn", "port", "health"]);
  expect(phases).toContain("location");
  if (stack.version.startsWith("2.")) {
    expect(phases.indexOf("agents")).toBeGreaterThan(
      phases.indexOf("location"),
    );
  }
  expect(completed).toContainEqual(expect.objectContaining({
    directory: state.directory,
    phase: "location",
  }));
  // The first scoped session must be usable without native background watches.
  expect(
    await state.native("/session", "POST", {
      title: "Admitted fixture directory",
    }),
  ).toMatchObject({ id: expect.any(String) });
  expect((await state.observe<{ requests: unknown[] }>()).requests).toEqual([]);
});
