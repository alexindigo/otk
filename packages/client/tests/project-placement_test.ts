// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  entityKey,
  inboxRequestMetadata,
  type ProjectSummary,
} from "@otk/protocol";
import { createEntityStateStore, projectContributingLeaves } from "@otk/client";
import { presentedEntity } from "../entity-state.ts";
import {
  childLiftsInactiveParent,
  placeProjectRow,
  projectBranchPlacement,
  projectPlacement,
} from "../project-placement.ts";

Deno.test("projectContributingLeaves exports the same archive/live-work boundary as server rollups", () => {
  const summaries = Object.fromEntries(
    ["/repo", "/live", "/old"].map((directory) => [
      directory,
      {
        directory,
        status: "none",
        unseenCount: 0,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        archived: directory === "/old",
        availability: directory === "/old" ? "removed" : "present",
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: directory,
        },
      } satisfies ProjectSummary,
    ]),
  );
  assertEquals(projectContributingLeaves("/repo", summaries), [
    "/repo",
    "/live",
  ]);
  assertEquals(projectContributingLeaves("/old", summaries), ["/old"]);
  for (const kind of ["checkout", "project"] as const) {
    for (
      const status of [
        "none",
        "finished",
        "working",
        "blocked",
        "dependencies",
      ] as const
    ) {
      const store = createEntityStateStore({
        read: () => ({
          [entityKey(kind, "/old")]: presentedEntity(kind, "/old", status),
        }),
      });
      assertEquals(
        projectContributingLeaves("/repo", summaries, store).includes("/old"),
        status !== "none" && status !== "finished",
      );
    }
    const store = createEntityStateStore({
      read: () => ({
        [entityKey(kind, "/old")]: {
          ...presentedEntity(kind, "/old", "finished"),
          liveWork: true,
        },
      }),
    });
    store.stale(true);
    assertEquals(projectContributingLeaves("/repo", summaries, store), [
      "/repo",
      "/live",
      "/old",
    ]);
  }
});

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

Deno.test("childLiftsInactiveParent and family placement inherit parent inactivity and lift only on attention or explicit active override", () => {
  assertEquals(
    childLiftsInactiveParent({
      section: "inactive",
      inactive: true,
      status: "none",
    }),
    false,
  );
  assertEquals(
    childLiftsInactiveParent({
      section: "live",
      inactive: false,
      inactivePolicy: true,
      status: "none",
    }),
    false,
  );
  assertEquals(
    childLiftsInactiveParent({
      section: "live",
      inactive: false,
      inactivePolicy: true,
      status: "working",
    }),
    true,
  );
  assertEquals(
    childLiftsInactiveParent({
      section: "live",
      inactive: false,
      status: "none",
    }),
    true,
  );

  const parent = placeProjectRow({
    status: "none",
    inactive: true,
    policy: "inactive",
    hasSessions: true,
  });
  const worktreeTopology = {
    repoID: "repo",
    canonicalRoot: "/repo",
    leafDirectory: "/repo.wt",
    parentDirectory: "/repo",
  };
  const groupedTopology = {
    repoID: "clone",
    canonicalRoot: "/repo",
    leafDirectory: "/repo-clone",
    parentDirectory: "/repo",
    group: "github.com/org/repo",
  };

  // Untracked/neutral worktree and remote-grouped clone under inactive parent land in inactive and never lift parent.
  const quietWorktree = placeProjectRow({
    lifecycle: {
      archived: false,
      availability: "unknown",
      topology: worktreeTopology,
    },
    status: "none",
    inactive: false,
    parentInactive: true,
    hasSessions: true,
  });
  const quietClone = placeProjectRow({
    lifecycle: {
      archived: false,
      availability: "present",
      topology: groupedTopology,
    },
    status: "none",
    inactive: false,
    parentInactive: true,
    hasSessions: true,
  });
  assertEquals(
    [quietWorktree.section, quietWorktree.group, quietWorktree.inactive],
    ["inactive", "inactive", true],
  );
  assertEquals(
    [quietClone.section, quietClone.group, quietClone.inactive],
    ["inactive", "inactive", true],
  );
  assertEquals(
    projectBranchPlacement(parent, [
      { ...quietWorktree, status: "none" },
      { ...quietClone, status: "none" },
    ]),
    undefined,
  );

  // Working remote-grouped clone with inactive=true places in live AND lifts parent.
  const workingClone = placeProjectRow({
    lifecycle: {
      archived: false,
      availability: "present",
      topology: groupedTopology,
    },
    status: "working",
    inactive: true,
    policy: "inactive",
    parentInactive: true,
    hasSessions: true,
  });
  assertEquals(workingClone.section, "live");
  assertEquals(workingClone.inactivePolicy, true);
  assertEquals(
    projectBranchPlacement(parent, [{ ...workingClone, status: "working" }]),
    {
      section: "live",
      annotation: undefined,
      group: "active",
      inactive: false,
      inactivePolicy: true,
    },
  );

  // Explicitly active child places in live and lifts parent with inactivePolicy: true.
  const explicitChild = placeProjectRow({
    lifecycle: {
      archived: false,
      availability: "present",
      topology: worktreeTopology,
    },
    status: "none",
    inactive: false,
    policy: "active",
    parentInactive: true,
    hasSessions: true,
  });
  assertEquals(explicitChild.section, "live");
  assertEquals(explicitChild.inactivePolicy, undefined);
  assertEquals(
    projectBranchPlacement(parent, [{ ...explicitChild, status: "none" }]),
    {
      section: "live",
      annotation: undefined,
      group: "active",
      inactive: false,
      inactivePolicy: true,
    },
  );

  // Zero-session template-discovered child under inactive parent stays in discovered without inactivePolicy.
  const discoveredChild = placeProjectRow({
    lifecycle: {
      archived: false,
      availability: "present",
      topology: worktreeTopology,
    },
    status: "none",
    inactive: false,
    parentInactive: true,
    added: false,
    hasSessions: false,
  });
  assertEquals(discoveredChild, {
    section: "discovered",
    annotation: undefined,
    group: "discovered",
    inactive: false,
  });
});
