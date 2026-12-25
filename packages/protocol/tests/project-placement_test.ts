// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { projectPlacement } from "../project-placement.ts";
import { UNKNOWN_REPOSITORY } from "../inbox.ts";

Deno.test("G2: projectPlacement keeps live archived and UNKNOWN_REPOSITORY checkouts out of archived; unseen finishes stay archived (2.31)", () => {
  for (
    const status of ["working", "blocked", "dependencies"] as const
  ) {
    assertEquals(
      projectPlacement({
        lifecycle: { archived: true },
        status,
        inactive: false,
        hasSessions: true,
      }).section,
      "live",
      `archived + ${status}`,
    );
    assertEquals(
      projectPlacement({
        lifecycle: {
          archived: false,
          availability: "unknown",
          topology: {
            repoID: "lost",
            canonicalRoot: UNKNOWN_REPOSITORY,
            leafDirectory: "/lost",
          },
        },
        status,
        inactive: false,
        hasSessions: true,
      }).section,
      "live",
      `unknown + ${status}`,
    );
  }
  assertEquals(
    projectPlacement({
      lifecycle: {
        archived: false,
        availability: "unknown",
        topology: {
          repoID: "lost",
          canonicalRoot: UNKNOWN_REPOSITORY,
          leafDirectory: "/lost",
        },
      },
      status: "none",
      inactive: false,
      hasSessions: true,
    }).section,
    "archived",
  );
  // Issue 2.31: a removed checkout with an unseen finish stays under Archived;
  // the Archived header shows its lamp and unseen count.
  for (
    const lifecycle of [
      { archived: true },
      {
        archived: false,
        availability: "unknown" as const,
        topology: {
          repoID: "lost",
          canonicalRoot: UNKNOWN_REPOSITORY,
          leafDirectory: "/lost",
        },
      },
    ]
  ) {
    assertEquals(
      projectPlacement({
        lifecycle,
        status: "finished",
        inactive: false,
        hasSessions: true,
      }).section,
      "archived",
    );
  }
  // Axiom 1: an unseen finish is never collapsed into Inactive.
  assertEquals(
    projectPlacement({ status: "finished", inactive: true, hasSessions: true })
      .section,
    "live",
  );
});
