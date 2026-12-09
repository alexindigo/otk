// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { ConfigError, loadServiceConfig } from "../../../core/config/loader.ts";
import { defaultsPath, fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

test("hydration loads shipped defaults with independent file and env overrides", async () => {
  const overlayPath = join(await fixture(), "hydration.toml");
  await Deno.writeTextFile(
    overlayPath,
    "[hydration]\nrecentSessionsPerProject = 25\n",
  );
  assertEquals(loadServiceConfig({ defaultsPath, env: {} }).config.hydration, {
    recentSessionsPerProject: 10,
    tasksPageSize: 50,
  });
  const load = (env: Record<string, string>) =>
    loadServiceConfig({ defaultsPath, overlayPath, env });
  assertEquals(load({}).config.hydration, {
    recentSessionsPerProject: 25,
    tasksPageSize: 50,
  });
  const result = load({ OTK_HYDRATION_TASKSPAGESIZE: "75" });
  assertEquals(result.config.hydration, {
    recentSessionsPerProject: 25,
    tasksPageSize: 75,
  });
  assertEquals(result.envOverridden, ["hydration.tasksPageSize"]);
  assertEquals(
    load({ OTK_HYDRATION_RECENTSESSIONSPERPROJECT: "30" }).config.hydration,
    { recentSessionsPerProject: 30, tasksPageSize: 50 },
  );
});

test("env lookup preserves case-insensitive suffixes and canonical config paths", () => {
  const result = loadServiceConfig({
    defaultsPath,
    env: {
      OTK_hydration_recentsessionsperproject: "20",
      OTK_HYDRATION_tasksPageSize: "40",
      "OTK_server.port": "9000",
      otk_SERVER_PORT: "9001",
    },
  });
  assertEquals(result.config.hydration, {
    recentSessionsPerProject: 20,
    tasksPageSize: 40,
  });
  assertEquals(result.config.server.port, 9000);
  assertEquals(result.envOverridden, [
    "hydration.recentSessionsPerProject",
    "hydration.tasksPageSize",
    "server.port",
  ]);
  const error = assertThrows(
    () =>
      loadServiceConfig({
        defaultsPath,
        env: { OTK_HYDRATION_TASKS_PAGE_SIZE: "40" },
      }),
    ConfigError,
  );
  assertEquals(error.problems, [
    "hydration.tasks.page.size (OTK_HYDRATION_TASKS_PAGE_SIZE): unknown node or section",
  ]);
});

test("both hydration settings accept the inclusive bounds in TOML and env", async () => {
  const overlayPath = join(await fixture(), "hydration.toml");
  for (const raw of ["1", "500"]) {
    await Deno.writeTextFile(
      overlayPath,
      `[hydration]\nrecentSessionsPerProject = ${raw}\ntasksPageSize = ${raw}\n`,
    );
    const value = Number(raw);
    const expected = { recentSessionsPerProject: value, tasksPageSize: value };
    assertEquals(
      loadServiceConfig({ defaultsPath, overlayPath, env: {} }).config
        .hydration,
      expected,
    );
    const env = {
      OTK_HYDRATION_RECENTSESSIONSPERPROJECT: raw,
      OTK_HYDRATION_TASKSPAGESIZE: raw,
    };
    assertEquals(
      loadServiceConfig({ defaultsPath, env }).config.hydration,
      expected,
    );
  }
});

test("both hydration settings reject out-of-range and fractional values in TOML and env", async () => {
  const overlayPath = join(await fixture(), "hydration.toml");
  for (const raw of ["0", "501", "1.5"]) {
    await Deno.writeTextFile(
      overlayPath,
      `[hydration]\nrecentSessionsPerProject = ${raw}\ntasksPageSize = ${raw}\n`,
    );
    const env = {
      OTK_HYDRATION_RECENTSESSIONSPERPROJECT: raw,
      OTK_HYDRATION_TASKSPAGESIZE: raw,
    };
    const fileError = assertThrows(
      () => loadServiceConfig({ defaultsPath, overlayPath, env: {} }),
      ConfigError,
    );
    const envError = assertThrows(
      () => loadServiceConfig({ defaultsPath, env }),
      ConfigError,
    );
    const why = raw === "1.5" ? "expected int" : "expected integer 1..500";
    const problems = [
      `hydration.recentSessionsPerProject (OTK_HYDRATION_RECENTSESSIONSPERPROJECT): ${why}`,
      `hydration.tasksPageSize (OTK_HYDRATION_TASKSPAGESIZE): ${why}`,
    ];
    assertEquals(envError.problems, problems);
    assertEquals(
      fileError.problems,
      raw === "1.5" ? problems.map((p) => `${p} in ${overlayPath}`) : problems,
    );
  }
});
