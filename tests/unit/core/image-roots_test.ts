// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { UNKNOWN_REPOSITORY } from "@otk/protocol";
import { ImageRoots } from "../../../core/files/image-roots.ts";

Deno.test("allowed image templates derive their project and checkouts from authority", () => {
  const canonicalRoot = "/p/otk";
  const topologies = ["/p/otk.ride", "/p/otk.x", "/p/otk.old"].map(
    (leafDirectory) => ({ repoID: "otk", canonicalRoot, leafDirectory }),
  );
  topologies.push({
    repoID: "unknown",
    leafDirectory: "/p/no-git",
    canonicalRoot: UNKNOWN_REPOSITORY,
  });
  const identity = {
    topology: (directory: string) =>
      topologies.find((t) => t.leafDirectory === directory),
    topologies: () => topologies,
    availability: (directory: string) =>
      directory === "/p/otk.old" ? "removed" as const : "present" as const,
  };
  const templates = [
    "{checkouts}",
    "~/Documents/{project}",
    "~/TemporaryFiles/{project}",
  ];
  const roots = new ImageRoots({ templates, identity, home: "/home/fixture" });
  assertEquals(roots.roots("/p/otk.ride"), [
    "/p/otk.ride",
    "/p/otk",
    "/p/otk.x",
    "/home/fixture/Documents/otk",
    "/home/fixture/TemporaryFiles/otk",
  ]);
  for (const project of ["luch", "no-git"]) {
    assertEquals(roots.roots(`/p/${project}`), [
      `/p/${project}`,
      `/home/fixture/Documents/${project}`,
      `/home/fixture/TemporaryFiles/${project}`,
    ]);
  }
  assertEquals(roots.roots("/p/.hidden"), ["/p/.hidden"]);
  assertEquals(
    new ImageRoots({ templates, identity, home: "relative" }).roots("/p/luch"),
    ["/p/luch"],
  );
  assertEquals(
    new ImageRoots({ templates: [], identity, home: "/home/fixture" }).roots(
      "/p/luch",
    ),
    [],
  );
});

Deno.test("ImageRoots merges scoped grants, shares project grants across worktrees, and honors empty templates", () => {
  const canonicalRoot = "/p/otk";
  const topologies = ["/p/otk.ride", "/p/otk.x"].map((leafDirectory) => ({
    repoID: "otk",
    canonicalRoot,
    leafDirectory,
  }));
  const identity = {
    topology: (directory: string) =>
      topologies.find((t) => t.leafDirectory === directory),
    topologies: () => topologies,
    availability: () => "present" as const,
  };
  const grantRows = [
    { scope: "session", scopeID: "ses_1", path: "/shots/session-only" },
    { scope: "project", scopeID: "/p/otk", path: "/shots/project-wide" },
    { scope: "program", scopeID: "prog_1", path: "/shots/program-wide" },
    { scope: "all", scopeID: "*", path: "/shots/global" },
    { scope: "all", scopeID: "*", path: "/" },
  ];
  const grants = {
    rootsFor(
      query: { sessionID?: string; projectRoot?: string; programID?: string },
    ) {
      return grantRows.filter((row) =>
        row.scope === "all" ||
        (row.scope === "session" && row.scopeID === query.sessionID) ||
        (row.scope === "project" && row.scopeID === query.projectRoot) ||
        (row.scope === "program" && row.scopeID === query.programID)
      ).map((row) => row.path);
    },
  };
  const roots = new ImageRoots({
    templates: ["{checkouts}"],
    home: "/home/fixture",
    identity,
    grants,
    programFor: (dir) =>
      dir === "/p/otk.ride" || dir === "/p/otk.x" || dir === "/p/sibling"
        ? "prog_1"
        : undefined,
  });

  assertEquals(roots.enabled(), true);
  assertEquals(roots.canonicalProjectRoot("/p/otk.ride"), "/p/otk");
  assertEquals(roots.canonicalProjectRoot("/p/otk.x"), "/p/otk");
  assertEquals(roots.canonicalProjectRoot("relative"), undefined);

  // Session 1 in worktree gets all 4 scopes (never "/")
  assertEquals(roots.roots("/p/otk.ride", "ses_1"), [
    "/p/otk.ride",
    "/p/otk",
    "/p/otk.x",
    "/shots/session-only",
    "/shots/project-wide",
    "/shots/program-wide",
    "/shots/global",
  ]);
  // Another session in another worktree of the same project gets project + program + all, NOT session-only
  assertEquals(roots.roots("/p/otk.x", "ses_2"), [
    "/p/otk.x",
    "/p/otk",
    "/p/otk.ride",
    "/shots/project-wide",
    "/shots/program-wide",
    "/shots/global",
  ]);
  // Sibling project in same program gets program + all, NOT project-wide
  assertEquals(roots.roots("/p/sibling", "ses_3"), [
    "/p/sibling",
    "/shots/program-wide",
    "/shots/global",
  ]);
  // Unrelated project gets only all
  assertEquals(roots.roots("/p/unrelated", "ses_4"), [
    "/p/unrelated",
    "/shots/global",
  ]);

  // Empty templates disables both template roots and scoped grants
  const disabled = new ImageRoots({
    templates: [],
    home: "/home/fixture",
    identity,
    grants,
  });
  assertEquals(disabled.enabled(), false);
  assertEquals(disabled.roots("/p/otk.ride", "ses_1"), []);
});
