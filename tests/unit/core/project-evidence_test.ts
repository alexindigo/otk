// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { savedProjectReactivation } from "../../../core/features/inbox.ts";
import {
  ProjectEvidenceReconciler,
  projectWatchEvent,
  rosterDirectoriesChanged,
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

Deno.test("rosterDirectoriesChanged detects membership changes independent of rank order", () => {
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a", "/b"]), new Set(["/b", "/a"])),
    false,
  );
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a", "/b"]), new Set(["/a", "/c"])),
    true,
  );
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a"]), new Set(["/a", "/b"])),
    true,
  );
});

Deno.test("degraded Git watches do not re-queue unchanged directories on roster order ticks", async () => {
  const root = await Deno.makeTempDir();
  const missing = `${root}/missing/leaf`;
  const second = `${root}/missing/second`;
  const diagnostics: string[] = [];
  const reads: string[] = [];
  let settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
    },
    (input) => {
      reads.push(input.directory);
      return Promise.resolve({
        directory: input.directory,
        directoryPresent: true,
        repository: null,
      });
    },
    (error) => {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    },
    () => settled.resolve(),
  );
  try {
    owner.roster([missing], true);
    await settled.promise;
    assertEquals(reads, [missing]);
    assertEquals(
      diagnostics.some((m) => m.includes("Project Git watch unavailable")),
      true,
    );

    // Same directory set (rank/order tick) must NOT re-queue the degraded entry.
    settled = Promise.withResolvers<void>();
    owner.roster([missing], true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertEquals(
      reads,
      [missing],
      "unchanged degraded directory must not be re-queued on roster tick",
    );

    // Actual directory set change re-reads the degraded entry plus the new one.
    owner.roster([missing, second], true);
    await settled.promise;
    assertEquals(reads, [missing, missing, second]);
  } finally {
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("recheck evaluates only changed admitted directories and pass-1 watch arming reconciles facts before settlement", async () => {
  const root = await Deno.makeTempDir();
  const dirA = `${root}/a`;
  const dirB = `${root}/b`;
  await Deno.mkdir(dirA);
  await Deno.mkdir(dirB);
  let canonicalA: string | undefined;
  const requested: string[] = [];
  const reconciled: { directory: string; state: string }[] = [];
  const pass2Gate = Promise.withResolvers<void>();
  const pass1Done = Promise.withResolvers<void>();
  let readsA = 0;
  let settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => {
        requested.push(directory);
        return {
          directory,
          ...(directory === dirA && canonicalA
            ? { canonical: canonicalA }
            : {}),
        };
      },
      reconcileEvidence: (facts) => {
        reconciled.push({
          directory: facts.directory,
          state: owner.state(facts.directory),
        });
        if (facts.directory === dirA && readsA === 1) {
          pass1Done.resolve();
        }
        return { repos: new Set(), directories: new Set() };
      },
    },
    async (input) => {
      if (input.directory === dirA) {
        readsA++;
        if (readsA === 2) await pass2Gate.promise;
      }
      return {
        directory: input.directory,
        directoryPresent: true,
        repository: null,
      };
    },
    (error) => settled.reject(error),
    () => settled.resolve(),
  );
  try {
    owner.roster([dirA, dirB]);
    await pass1Done.promise;
    // Pass-1 reconciled facts immediately while keeping state "pending" until pass 2 settles.
    assertEquals(
      reconciled.some((r) => r.directory === dirA && r.state === "pending"),
      true,
    );
    assertEquals(owner.state(dirA), "pending");

    pass2Gate.resolve();
    await settled.promise;
    assertEquals(owner.state(dirA), "known");
    assertEquals(owner.state(dirB), "known");

    // recheck with unchanged request only inspects dirA (not dirB) and queues nothing.
    requested.length = 0;
    const readsBefore = readsA;
    owner.recheck(new Set([dirA, `${root}/unadmitted`]));
    assertEquals(requested, [dirA]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(readsA, readsBefore);

    // recheck with changed request inspects only dirA and re-reads only dirA.
    requested.length = 0;
    settled = Promise.withResolvers<void>();
    canonicalA = `${root}/main`;
    owner.recheck(new Set([dirA]));
    assertEquals(requested, [dirA]);
    await settled.promise;
    assertEquals(readsA, readsBefore + 1);
  } finally {
    pass2Gate.resolve();
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});
