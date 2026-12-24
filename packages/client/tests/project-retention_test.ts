// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  projectReleased,
  removedProjects,
  retainedProjectDirectories,
} from "../project-retention.ts";

Deno.test("projectReleased follows placement rather than policy or a missing row", () => {
  for (
    const section of [
      "live",
      "discovered",
      "inactive",
      "archived",
      undefined,
    ] as const
  ) {
    assertEquals(
      projectReleased({ section }),
      section === "inactive" || section === "archived",
    );
  }
  assertEquals(projectReleased(undefined), false);
});

Deno.test("removedProjects returns only previously known directories absent from the complete inbox", () => {
  const previous = new Set(["/removed", "/kept"]);
  const current = new Set(["/kept", "/new"]);
  assertEquals(removedProjects(previous, current), ["/removed"]);
  assertEquals(removedProjects([], current), []);
  assertEquals([...previous], ["/removed", "/kept"]);
});

Deno.test("retainedProjectDirectories includes every complete inbox project source once", () => {
  assertEquals([...retainedProjectDirectories({
    projects: [{
      directory: "/tracked",
      added: true,
      inactive: false,
      lastVisit: 1,
    }],
    summaries: {
      "/summarized": {
        directory: "/summarized",
        status: "none",
        lastActivity: 1,
        sessionCount: 0,
        unseenCount: 0,
        authority: "current",
      },
    },
    tasks: [{
      id: "task",
      directory: "/task",
      name: "Task",
      sessions: [],
      order: 0,
    }],
    discovered: ["/discovered", "/tracked"],
    seen: {},
    finishes: {},
    pathTemplates: [],
  })], ["/tracked", "/summarized", "/task", "/discovered"]);
});
