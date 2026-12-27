// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inboxRequestMetadata } from "@otk/protocol";
import {
  placeProjectRow,
  projectBranchPlacement,
  projectPlacement,
} from "../project-placement.ts";

Deno.test("placement keeps unproven lifecycle live and respects manual inactivity", () => {
  for (const availability of ["present", "unknown"] as const) {
    for (const status of ["working", "blocked", "finished", "none"] as const) {
      const row = projectPlacement({
        lifecycle: { availability, archived: false },
        status,
        inactive: true,
        hasSessions: true,
      });
      assertEquals(row, {
        section: status === "none" ? "inactive" : "live",
        annotation: undefined,
      });
    }
  }
  assertEquals(
    projectPlacement({ status: "none", inactive: false, hasSessions: false })
      .section,
    "discovered",
  );
});

Deno.test("a checkout with an unknown repository is never placed as a live project", () => {
  for (const status of ["working", "blocked", "none"] as const) {
    assertEquals(
      projectPlacement({
        lifecycle: {
          availability: "unknown",
          archived: false,
          topology: {
            repoID: "lost",
            canonicalRoot: "otk:unknown-repository",
            leafDirectory: "/lost",
          },
        },
        status,
        inactive: false,
        hasSessions: true,
      }).section,
      "archived",
    );
  }
});

Deno.test("D78: a yellow checkout with live work does not move into Archived", () => {
  const placement = {
    lifecycle: { archived: true },
    status: "finished" as const,
    inactive: true,
    hasSessions: true,
  };
  assertEquals(projectPlacement(placement).section, "archived");
  assertEquals(
    projectPlacement({ ...placement, liveWork: true }).section,
    "live",
  );
});

Deno.test("branch placement preserves the manual mark and only live children lift the parent", () => {
  const quiet = { status: "none", hasSessions: true } as const;
  const parent = placeProjectRow({ ...quiet, inactive: true });
  const archived = placeProjectRow({
    ...quiet,
    lifecycle: { archived: true },
    inactive: false,
  });
  const live = placeProjectRow({ ...quiet, inactive: false });
  assertEquals([parent.section, parent.group, parent.inactive], [
    "inactive",
    "inactive",
    true,
  ]);
  assertEquals(projectBranchPlacement(parent, [archived]), undefined);
  const lifted = projectBranchPlacement(parent, [archived, live]);
  assertEquals(lifted, {
    section: "live",
    annotation: undefined,
    group: "active",
    inactive: false,
    inactivePolicy: true,
  });
  const groupedInactiveChild = placeProjectRow({
    ...quiet,
    inactive: true,
    lifecycle: {
      archived: false,
      topology: {
        repoID: "repo",
        canonicalRoot: "/repo",
        leafDirectory: "/repo-wt",
        parentDirectory: "/repo",
        group: "github.com/org/repo",
      },
    },
  });
  assertEquals(groupedInactiveChild.section, "live");
  assertEquals(groupedInactiveChild.inactivePolicy, true);
  assertEquals(
    projectBranchPlacement(parent, [archived, groupedInactiveChild]),
    undefined,
  );
});

Deno.test("explicitly added projects stay live even with zero sessions until marked inactive or archived", () => {
  assertEquals(
    placeProjectRow({
      status: "none",
      inactive: false,
      added: true,
      hasSessions: false,
    }),
    {
      section: "live",
      annotation: undefined,
      group: "active",
      inactive: false,
    },
  );
  assertEquals(
    placeProjectRow({
      status: "none",
      inactive: true,
      added: true,
      hasSessions: false,
    }).section,
    "inactive",
  );
  assertEquals(
    placeProjectRow({
      lifecycle: { archived: true },
      status: "none",
      inactive: false,
      added: true,
      hasSessions: false,
    }).section,
    "archived",
  );
  assertEquals(
    placeProjectRow({
      lifecycle: {
        archived: false,
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/repo-wt",
          parentDirectory: "/repo",
          group: "github.com/org/repo",
        },
      },
      status: "none",
      inactive: true,
      added: true,
      hasSessions: false,
    }).section,
    "discovered",
  );
  assertEquals(inboxRequestMetadata["projects.add"].suppressLamp, true);
  assertEquals(inboxRequestMetadata["projects.inactive"].suppressLamp, true);
});
