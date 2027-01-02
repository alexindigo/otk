// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ProjectStatus } from "../inbox.ts";
import {
  contributingProjectLeaves,
  effectiveProjectInactive,
  isCheckoutArchived,
  projectPlacement,
} from "../project-placement.ts";

const worktree = {
  repoID: "repo",
  canonicalRoot: "/repo",
  leafDirectory: "/repo.wt",
  parentDirectory: "/repo",
};

const groupedClone = {
  repoID: "clone-repo",
  canonicalRoot: "/repo",
  leafDirectory: "/repo-clone",
  parentDirectory: "/repo",
  group: "github.com/org/repo",
};

Deno.test("isCheckoutArchived shares placement rules, including live work and unknown repositories", () => {
  const lifecycle = {
    archived: true,
    availability: "removed" as const,
    topology: worktree,
  };
  assertEquals(
    isCheckoutArchived({ lifecycle: { ...lifecycle, archived: false } }),
    false,
  );
  for (const status of ["none", "finished"] as const) {
    assertEquals(isCheckoutArchived({ lifecycle, status }), true);
  }
  for (const status of ["working", "blocked", "dependencies"] as const) {
    assertEquals(isCheckoutArchived({ lifecycle, status }), false);
  }
  assertEquals(isCheckoutArchived({ lifecycle, dependencies: 1 }), false);
  assertEquals(isCheckoutArchived({ lifecycle, liveWork: true }), false);
  assertEquals(
    isCheckoutArchived({
      lifecycle: {
        ...lifecycle,
        topology: { ...worktree, canonicalRoot: "otk:unknown-repository" },
      },
      status: "working",
    }),
    true,
  );
});

Deno.test("contributingProjectLeaves preserves self, filters children, deduplicates and falls back only for an empty inventory", () => {
  const archived = (leaf: string) => leaf === "/old";
  assertEquals(contributingProjectLeaves("/repo", [], archived), ["/repo"]);
  assertEquals(
    contributingProjectLeaves(
      "/repo",
      ["/repo", "/live", "/old", "/live"],
      archived,
    ),
    ["/repo", "/live"],
  );
  assertEquals(contributingProjectLeaves("/old", ["/old"], archived), ["/old"]);
  assertEquals(
    contributingProjectLeaves("/repo", ["/live", "/old"], archived),
    ["/live"],
  );
  assertEquals(contributingProjectLeaves("/repo", ["/old"], archived), []);
});

Deno.test("effectiveProjectInactive resolves root, worktree, and remote-grouped clone policies", () => {
  // Root owns its own inactive flag.
  assertEquals(effectiveProjectInactive({ inactive: false }), false);
  assertEquals(effectiveProjectInactive({ inactive: true }), true);

  // Non-grouped worktree under active parent honors its own inactive flag.
  assertEquals(
    effectiveProjectInactive({
      topology: worktree,
      inactive: false,
      parentInactive: false,
    }),
    false,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: worktree,
      inactive: true,
      policy: "inactive",
      parentInactive: false,
    }),
    true,
  );

  // Non-grouped worktree under inactive parent inherits inactive unless policy === "active".
  assertEquals(
    effectiveProjectInactive({
      topology: worktree,
      inactive: false,
      parentInactive: true,
    }),
    true,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: worktree,
      inactive: true,
      policy: "inactive",
      parentInactive: true,
    }),
    true,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: worktree,
      inactive: false,
      policy: "active",
      parentInactive: true,
    }),
    false,
  );

  // Remote-grouped clone under active parent stays active per D84.
  assertEquals(
    effectiveProjectInactive({
      topology: groupedClone,
      inactive: false,
      parentInactive: false,
    }),
    false,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: groupedClone,
      inactive: true,
      policy: "inactive",
      parentInactive: false,
    }),
    false,
  );

  // Remote-grouped clone under inactive parent inherits inactive unless policy === "active".
  assertEquals(
    effectiveProjectInactive({
      topology: groupedClone,
      inactive: false,
      parentInactive: true,
    }),
    true,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: groupedClone,
      inactive: true,
      policy: "inactive",
      parentInactive: true,
    }),
    true,
  );
  assertEquals(
    effectiveProjectInactive({
      topology: groupedClone,
      inactive: false,
      policy: "active",
      parentInactive: true,
    }),
    false,
  );
});

Deno.test("projectPlacement enforces parent-inactive inheritance, discovered preservation, Axiom 1, and D78", () => {
  // Quiet worktree and remote-grouped clone under inactive parent land in inactive.
  for (const topology of [worktree, groupedClone]) {
    assertEquals(
      projectPlacement({
        lifecycle: { archived: false, availability: "unknown", topology },
        status: "none",
        inactive: false,
        parentInactive: true,
        hasSessions: true,
      }).section,
      "inactive",
    );
    assertEquals(
      projectPlacement({
        lifecycle: { archived: false, availability: "present", topology },
        status: "none",
        inactive: true,
        policy: "inactive",
        parentInactive: true,
        hasSessions: true,
      }).section,
      "inactive",
    );
    // Explicit active override places child in live.
    assertEquals(
      projectPlacement({
        lifecycle: { archived: false, availability: "present", topology },
        status: "none",
        inactive: false,
        policy: "active",
        parentInactive: true,
        hasSessions: true,
      }).section,
      "live",
    );
  }

  // Remote-grouped clone under active parent stays live even with old inactive=true (D84).
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: false,
        availability: "present",
        topology: groupedClone,
      },
      status: "none",
      inactive: true,
      parentInactive: false,
      hasSessions: true,
    }).section,
    "live",
  );

  // Zero-session template-discovered child under inactive parent stays in discovered.
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: false,
        availability: "present",
        topology: worktree,
      },
      status: "none",
      inactive: false,
      parentInactive: true,
      added: false,
      hasSessions: false,
    }).section,
    "discovered",
  );

  // Axiom 1: any live or unseen attention overrides parentInactive.
  for (
    const status of [
      "working",
      "blocked",
      "finished",
      "dependencies",
    ] as ProjectStatus[]
  ) {
    assertEquals(
      projectPlacement({
        lifecycle: {
          archived: false,
          availability: "present",
          topology: worktree,
        },
        status,
        inactive: false,
        parentInactive: true,
        hasSessions: true,
      }).section,
      "live",
    );
  }
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: false,
        availability: "present",
        topology: worktree,
      },
      status: "none",
      dependencies: 1,
      inactive: false,
      parentInactive: true,
      hasSessions: true,
    }).section,
    "live",
  );
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: false,
        availability: "present",
        topology: worktree,
      },
      status: "none",
      dependencies: 1,
      inactive: false,
      parentInactive: true,
      added: false,
      hasSessions: false,
    }).section,
    "live",
  );
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: true,
        availability: "removed",
        topology: worktree,
      },
      status: "none",
      liveWork: true,
      inactive: false,
      parentInactive: true,
      hasSessions: true,
    }).section,
    "live",
  );
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: true,
        availability: "removed",
        topology: worktree,
      },
      status: "finished",
      liveWork: true,
      inactive: false,
      parentInactive: true,
      hasSessions: true,
    }).section,
    "live",
  );

  // D78: archived without live work always lands in archived.
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: true,
        availability: "removed",
        topology: worktree,
      },
      status: "none",
      inactive: false,
      parentInactive: true,
      hasSessions: true,
    }),
    { section: "archived", annotation: "removed" },
  );
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: true,
        availability: "removed",
        topology: worktree,
      },
      status: "finished",
      inactive: false,
      parentInactive: true,
      hasSessions: true,
    }),
    { section: "archived", annotation: "removed" },
  );
});
