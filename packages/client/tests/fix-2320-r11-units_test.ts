// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ProjectSummary, TaskRecord } from "@otk/protocol";
import { shouldDeferUnreachableGrace } from "../connection.ts";
import {
  createInbox,
  createProjectDirectoryIndex,
  projectDirectory,
} from "../inbox.ts";
import {
  bootTranscript,
  selectEagerCacheDirectories,
} from "../server-resources.ts";
import { sameSelection } from "../shell-navigation.ts";

function summary(
  directory: string,
  extra: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 1,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
    scopes: [directory],
    topology: {
      repoID: `repo:${directory}`,
      leafDirectory: directory,
      canonicalRoot: directory,
    },
    ...extra,
  };
}

function task(id: string, directory: string, order = 0): TaskRecord {
  return {
    id,
    directory,
    name: `Task ${id}`,
    order,
    sessions: [`tstv1-${id}`],
  };
}

Deno.test("2.320 R11 createProjectDirectoryIndex matches projectDirectory across memberships, scopes, repoIDs, and ambiguity", () => {
  const summaries: Record<string, ProjectSummary> = {
    "/repo": summary("/repo", {
      scopes: ["/repo", "/repo/sub", "/shared"],
      topology: {
        repoID: "r1",
        leafDirectory: "/repo",
        canonicalRoot: "/repo",
      },
      memberships: [
        {
          source: "test",
          repoID: "r1",
          directory: "/repo/member",
          leafDirectory: "/repo",
          availability: "present",
          kind: "checkout",
        },
      ],
    }),
    "/other": summary("/other", {
      scopes: ["/other", "/shared"],
      topology: {
        repoID: "r2",
        leafDirectory: "/other",
        canonicalRoot: "/other",
      },
    }),
  };
  const index = createProjectDirectoryIndex(summaries);
  for (
    const [dir, repoID] of [
      ["/repo", undefined],
      ["/repo/sub", undefined],
      ["/repo/member", undefined],
      ["/repo/member", "r1"],
      ["/repo/member", "r2"],
      ["/shared", undefined],
      ["/shared", "r1"],
      ["/shared", "r2"],
      ["/unknown", undefined],
    ] as const
  ) {
    assertEquals(
      index.resolve(dir, repoID),
      projectDirectory(dir, summaries, repoID),
      `mismatch for (${dir}, ${repoID})`,
    );
  }
  // Ambiguous scope without repoID returns original directory; with repoID disambiguates.
  assertEquals(index.resolve("/shared"), "/shared");
  assertEquals(index.resolve("/shared", "r1"), "/repo");
  assertEquals(index.resolve("/shared", "r2"), "/other");
});

Deno.test("2.320 R11 inbox.seedProjects batches multiple projects into one reactive publish and updates index on inbox.summaries", () => {
  const summaries: Record<string, ProjectSummary> = {};
  const projects = [];
  for (let i = 0; i < 762; i++) {
    const dir = `/p-${i}`;
    summaries[dir] = summary(dir, { lastActivity: i });
    projects.push({
      directory: dir,
      added: true,
      inactive: false,
      lastVisit: i,
    });
  }
  const inbox = createInbox({
    call: () => Promise.resolve(undefined as never),
  });
  let publishes = 0;
  const stop = inbox.observeChanges(() => {
    publishes++;
  });
  try {
    inbox.seed!({ projects, summaries });
    publishes = 0;
    const batch = Array.from({ length: 100 }, (_, i) => ({
      directory: `/p-${i}`,
      tasks: [task(`t-${i}`, `/p-${i}`)],
    }));
    inbox.seedProjects!(batch);
    assertEquals(
      publishes,
      1,
      "seedProjects must flush once for the whole batch",
    );
    assertEquals(inbox.projectTasks("/p-0")?.map((t) => t.id), ["t-0"]);
    assertEquals(inbox.projectTasks("/p-99")?.map((t) => t.id), ["t-99"]);

    // Live inbox.summaries invalidates the directory index cleanly.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 0,
      generation: "g1",
      revision: 0,
      summaryRevision: 1,
      inbox: {
        projects: [{
          directory: "/leaf",
          added: true,
          inactive: false,
          lastVisit: 1,
        }],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/leaf": summary("/leaf", {
            scopes: ["/leaf"],
            topology: {
              repoID: "r-leaf",
              leafDirectory: "/leaf",
              canonicalRoot: "/leaf",
            },
          }),
        },
      },
    });
    inbox.mergeProjectTasks!("/leaf/sub", [task("t-sub", "/leaf/sub")]);
    assertEquals(inbox.projectTasks("/leaf/sub")?.map((t) => t.id), ["t-sub"]);
    inbox.receive({
      t: "inbox.summaries",
      generation: "g1",
      from: 1,
      revision: 2,
      summaries: [
        summary("/leaf", {
          scopes: ["/leaf", "/leaf/sub"],
          topology: {
            repoID: "r-leaf",
            leafDirectory: "/leaf",
            canonicalRoot: "/leaf",
          },
        }),
      ],
    });
    assertEquals(inbox.projectTasks("/leaf")?.map((t) => t.id), ["t-sub"]);
  } finally {
    stop();
    inbox.stop();
  }
});

Deno.test("2.320 R11 selectEagerCacheDirectories picks only the active route target or single most recent fallback", () => {
  const roster = {
    projects: [
      { directory: "/a", added: true, inactive: false, lastVisit: 10 },
      { directory: "/b", added: true, inactive: false, lastVisit: 50 },
      { directory: "/c", added: true, inactive: false, lastVisit: 20 },
    ],
    summaries: {
      "/a": summary("/a", { lastActivity: 100, scopes: ["/a", "/a/sub"] }),
      "/b": summary("/b", { lastActivity: 500 }),
      "/c": summary("/c", { lastActivity: 200 }),
    },
    projectLocations: [
      { sidecarId: "local", directory: "/a", sessionID: "tstv1-a" },
      { sidecarId: "local", directory: "/c", sessionID: "tstv1-c" },
    ],
  };
  assertEquals(
    selectEagerCacheDirectories({
      sidecarId: "local",
      roster,
      hash: "#/local/tstv1-a",
    }),
    ["/a"],
  );
  assertEquals(
    selectEagerCacheDirectories({
      sidecarId: "local",
      roster,
      hash: "#project/local/%2Fa%2Fsub",
    }),
    ["/a"],
  );
  assertEquals(
    selectEagerCacheDirectories({
      sidecarId: "local",
      roster,
      hash: "#project/local/%2Fc/new/draft-1",
    }),
    ["/c"],
  );
  assertEquals(
    selectEagerCacheDirectories({
      sidecarId: "local",
      roster,
      hash: "",
    }),
    ["/b"],
  );
  assertEquals(
    selectEagerCacheDirectories({
      sidecarId: "local",
      roster,
      requestedSessions: [{ sessionID: "tstv1-child", rootID: "tstv1-c" }],
    }),
    ["/c"],
  );
});

Deno.test("bootTranscript names the session in the URL for its own server only", () => {
  assertEquals(bootTranscript("local", "#/local/tstv1-a"), "tstv1-a");
  assertEquals(
    bootTranscript("local", "#/local/tstv1-root/tstv1-child"),
    "tstv1-child",
  );
  assertEquals(bootTranscript("remote", "#/local/tstv1-a"), undefined);
  assertEquals(bootTranscript("local", "#project/local/%2Fa"), undefined);
  assertEquals(bootTranscript("local", ""), undefined);
  assertEquals(bootTranscript("local", undefined), undefined);
});

Deno.test("2.320 R11 shouldDeferUnreachableGrace and sameSelection enforce exact contracts", () => {
  assertEquals(
    shouldDeferUnreachableGrace({ welcomed: false, recovered: false }),
    false,
  );
  assertEquals(
    shouldDeferUnreachableGrace({
      welcomed: true,
      recovered: false,
      frameType: "welcome",
    }),
    true,
  );
  assertEquals(
    shouldDeferUnreachableGrace({ welcomed: true, recovered: false }),
    true,
  );
  assertEquals(
    shouldDeferUnreachableGrace({
      welcomed: true,
      recovered: false,
      frameType: "ping",
    }),
    false,
  );
  assertEquals(
    shouldDeferUnreachableGrace({
      welcomed: true,
      recovered: true,
      frameType: "inbox.patch",
    }),
    false,
  );

  const base = { sidecarId: "local", sessionID: "tstv1-a" };
  assertEquals(sameSelection(undefined, undefined), true);
  assertEquals(sameSelection(base, undefined), false);
  assertEquals(sameSelection(base, { ...base }), true);
  assertEquals(sameSelection(base, { ...base, taskMember: true }), false);
  assertEquals(sameSelection(base, { ...base, metadataOnly: true }), false);
  assertEquals(sameSelection(base, { ...base, rootID: "tstv1-r" }), false);
});
