// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { savedProjectReactivation } from "../../../core/features/inbox.ts";
import {
  ProjectEvidenceReconciler,
  projectWatchEvent,
  settledEvidence,
} from "../../../core/index/project-evidence.ts";

Deno.test("pending Git evidence defers only saved reactivation", () => {
  assertEquals(savedProjectReactivation("pending", false), "defer");
});
Deno.test("settled grouped clone keeps the saved inactive setting", () => {
  assertEquals(savedProjectReactivation("known", true), "keep");
});
Deno.test("settled standalone project can reactivate its saved setting", () => {
  assertEquals(savedProjectReactivation("known", false), "reactivate");
});
Deno.test("unavailable Git evidence never authorizes a saved write", () => {
  assertEquals(savedProjectReactivation("unavailable", false), "keep");
});
Deno.test("confirmed no Git or no remote is known, not a failed observation", () => {
  const directory = "/repo";
  const git = {
    checkout: directory,
    root: directory,
    present: true,
    evidence: "git",
  } as const;
  assertEquals(settledEvidence(undefined), "unavailable");
  assertEquals(settledEvidence({ directory, repository: git }), "unavailable");
  assertEquals(settledEvidence({ directory, repository: null }), "known");
  assertEquals(
    settledEvidence({ directory, repository: { ...git, remote: null } }),
    "known",
  );
});
Deno.test("project evidence watch includes exact checkout, restored root and common config", () => {
  const directory = "/src/repo.work";
  const common = "/src/repo/.git";
  assertEquals(
    projectWatchEvent(directory, directory, directory + "/.git"),
    true,
  );
  assertEquals(
    projectWatchEvent(directory, directory, directory + "/README.md"),
    false,
  );
  assertEquals(projectWatchEvent(directory, "/src", directory), true);
  assertEquals(projectWatchEvent(directory, "/src", "/src/other"), false);
  assertEquals(projectWatchEvent(directory, common, common + "/config"), true);
  assertEquals(projectWatchEvent(directory, common, common + "/index"), false);
});

Deno.test("recovery hints invalidate evidence without adding a roster row", async () => {
  const directory = await Deno.makeTempDir();
  let canonical: string | undefined;
  let settled = Promise.withResolvers<void>();
  const reads: (string | undefined)[] = [];
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory, canonical }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
    },
    (input) => {
      reads.push(input.canonical);
      return Promise.resolve({
        directory,
        directoryPresent: true,
        repository: null,
      });
    },
    (error) => settled.reject(error),
    () => settled.resolve(),
  );
  try {
    owner.roster([directory]);
    await settled.promise;
    const before = reads.length;
    settled = Promise.withResolvers<void>();
    canonical = directory + "-main";
    owner.roster([directory], false);
    await settled.promise;
    assertEquals(reads.slice(before), [canonical]);
  } finally {
    await owner.close();
    await Deno.remove(directory);
  }
});
