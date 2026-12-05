// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectSeed } from "@otk/harness";
import { dirname, join } from "@std/path";
import { VISUAL_TIME } from "./visual-canon-content.ts";

/** Fixed native inventory with distinguishing words beyond the sidebar's width. */
export function sidebarWorktreeSeeds(
  canonicalRoot: string,
  repoID: string,
): ProjectSeed[] {
  const siblings = [
    "infrastructure-release-automation.backup-helpers.pre-release-20261031",
    "infrastructure-release-automation.catalog-refresh.pre-release-20261031",
    "infrastructure-release-automation.storage-audit.pre-release-20261031",
  ];
  return [
    canonicalRoot,
    ...siblings.map((name) => join(dirname(canonicalRoot), name)),
  ]
    .map((directory) => ({
      directory,
      authority: "current",
      hasSessions: true,
      sessionCount: directory === canonicalRoot ? 2 : 1,
      lastActivity: VISUAL_TIME - 60_000,
      topology: {
        repoID,
        canonicalRoot,
        leafDirectory: directory,
        ...(directory === canonicalRoot
          ? {}
          : { parentDirectory: canonicalRoot }),
      },
    }));
}
