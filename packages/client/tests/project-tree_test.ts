// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { projectGroup } from "../project-placement.ts";
import {
  archiveHasAttention,
  type ProgramSectionEntry,
  projectRepositoryKey,
  projectSections,
  projectTree,
  projectTreeKey,
  visibleProgramNeighbor,
  visibleProgramSections,
} from "../project-tree.ts";
import type { ProjectProjectionRow } from "../project-projection.ts";
import { treePaths } from "../tree-paths.ts";

const row = (directory: string, parent?: string, sidecarId = "local") => ({
  directory,
  sidecarId,
  status: "none",
  topology: {
    ...(parent ? { parentDirectory: parent } : {}),
    canonicalRoot: parent ?? directory,
    repoID: "repository",
  },
} as ProjectProjectionRow & { sidecarId: string });

Deno.test("sidebar sections honor activity lifting without reclassifying from the lamp or stored policy", () => {
  const lifted = {
    ...row("/repo"),
    section: "live" as const,
    inactivePolicy: true,
    status: "working" as const,
  };
  const quiet = {
    ...row("/quiet"),
    section: "inactive" as const,
    status: "none" as const,
  };
  const archived = { ...row("/tree", "/repo"), section: "archived" as const };
  const foreign = { ...archived, sidecarId: "remote" };
  const discovered = { ...row("/template"), section: "discovered" as const };
  const sections = projectSections([
    quiet,
    foreign,
    lifted,
    archived,
    discovered,
  ]);
  assertEquals(sections.active.map(({ project }) => project), [lifted]);
  assertEquals(projectGroup(sections.active[0].project), "active");
  assertEquals(sections.inactive.map(({ project }) => project), [quiet]);
  assertEquals(sections.archives.get(projectRepositoryKey(lifted)), [archived]);
  assertEquals(
    sections.archiveParents.get(projectRepositoryKey(lifted))?.project,
    lifted,
  );
  assertEquals(sections.orphanArchives, [foreign]);
  assertEquals(sections.discovered.map(({ project }) => project), [discovered]);
  assertEquals(sections.discoveredAttention, []);
});

Deno.test("project tree preserves topology and server identity independently of status", () => {
  const root = row("/repo"), child = row("/tree", "/repo");
  child.status = "working";
  const foreign = row("/tree", "/repo", "other");
  const tree = projectTree([root, child, foreign]);
  assertEquals(tree.map((node) => node.project.directory), ["/repo", "/tree"]);
  assertEquals(tree[0].children[0].key, projectTreeKey(child));
  assertEquals(tree[0].children[0].project.status, "working");
  assertEquals(tree[1].children, []);
});
Deno.test("missing and cyclic project parents never hide projects", () => {
  const a = row("/a", "/b"), b = row("/b", "/a");
  a.topology!.canonicalRoot = b.topology!.canonicalRoot = "/repo";
  const tree = projectTree([
    a,
    b,
    row("/c", "/missing"),
  ]);
  assertEquals(tree.length, 3);
  assertEquals(tree.every((node) => node.children.length === 0), true);
});
Deno.test("project branches require the same proven repository, not only a matching parent path", () => {
  const root = row("/repo"), child = row("/tree", "/repo");
  child.topology = { ...child.topology!, repoID: "other" };
  assertEquals(projectTree([root, child]).length, 2);
  child.topology = {
    ...child.topology,
    repoID: "repository",
    canonicalRoot: "/different",
  };
  assertEquals(projectTree([root, child]).length, 2);
});
Deno.test("D84 uses the published group, not a clone's native repository ID", () => {
  const root = row("/repo"), clone = row("/clone", "/repo");
  root.topology!.group = clone.topology!.group = "github.com/example/repo";
  clone.topology!.repoID = "different-native-id";
  assertEquals(projectTree([root, clone]).map((p) => p.children.length), [1]);
  clone.topology!.group = "github.com/example/other";
  clone.topology!.repoID = root.topology!.repoID;
  assertEquals(projectTree([root, clone]).map((p) => p.children.length), [
    0,
    0,
  ]);
});
Deno.test("virtual tree paths stop at the last sibling, retaining ancestor continuations", () => {
  assertEquals(treePaths([0, 1, 2, 2, 1, 0], (value) => value), [
    [],
    [true],
    [true, true],
    [true, false],
    [false],
    [],
  ]);
});

Deno.test("visibleProgramSections hides empty programs including Other while keeping created, pending and renaming ones", () => {
  const node = { key: "k1", project: row("/a"), children: [] };
  const section = (
    id: string,
    name: string,
    hasProject: boolean,
  ): ProgramSectionEntry<ReturnType<typeof row>> => ({
    key: JSON.stringify(["local", id]),
    sidecarId: "local",
    id,
    name,
    nodes: hasProject ? [node] : [],
  });
  const alpha = section("p1", "Alpha", true);
  const empty = section("p2", "Empty", false);
  const fresh = section("p3", "Fresh", false);
  const renaming = section("p4", "RenameMe", false);
  const pending = section("pending:1", "Optimistic", false);
  const otherEmpty = section("none", "Other", false);
  const otherFilled = section("none", "Other", true);

  assertEquals(
    visibleProgramSections([alpha, empty, otherEmpty]).map((s) => s.id),
    ["p1"],
  );
  assertEquals(
    visibleProgramSections([empty, otherEmpty]).map((s) => s.id),
    [],
  );
  assertEquals(
    visibleProgramSections(
      [alpha, empty, fresh, renaming, pending, otherFilled],
      {
        created: (item) => item.key === fresh.key,
        renaming: renaming.key,
      },
    ).map((s) => s.id),
    ["p1", "p3", "p4", "pending:1", "none"],
  );

  // Keyboard neighbor steps over hidden programs and ignores Other.
  const beta = section("p5", "Beta", true);
  const shown = visibleProgramSections([alpha, empty, beta, otherFilled]);
  assertEquals(
    visibleProgramNeighbor(
      shown,
      { sidecarId: "local", id: "p1", delta: 1 },
      "none",
    )?.id,
    "p5",
  );
  assertEquals(
    visibleProgramNeighbor(
      shown,
      { sidecarId: "local", id: "p5", delta: -1 },
      "none",
    )?.id,
    "p1",
  );
  assertEquals(
    visibleProgramNeighbor(
      shown,
      { sidecarId: "local", id: "p5", delta: 1 },
      "none",
    ),
    undefined,
  );
});

Deno.test("archiveHasAttention and projectSections attach quiet inactive-parent archives and isolate attention-bearing ones", () => {
  assertEquals(archiveHasAttention([{ status: "none" }]), false);
  assertEquals(
    archiveHasAttention([{ status: "none" }, { status: "finished" }]),
    true,
  );

  const root = {
    ...row("/repo"),
    section: "inactive" as const,
    inactive: true,
    status: "none" as const,
  };
  const wt1 = {
    ...row("/repo.wt1", "/repo"),
    section: "inactive" as const,
    inactive: true,
    status: "none" as const,
  };
  const wt2 = {
    ...row("/repo.wt2", "/repo"),
    section: "inactive" as const,
    inactive: true,
    status: "none" as const,
  };
  const quietArchived = {
    ...row("/repo.pr1", "/repo"),
    section: "archived" as const,
    status: "none" as const,
  };
  const repoKey = projectRepositoryKey(root);

  const quietSections = projectSections([root, wt1, wt2, quietArchived]);
  assertEquals(quietSections.active, []);
  assertEquals(quietSections.inactive.length, 1);
  assertEquals(quietSections.inactive[0].project, root);
  assertEquals(
    quietSections.inactive[0].children.map((c) => c.project.directory),
    ["/repo.wt1", "/repo.wt2"],
  );
  assertEquals(quietSections.inactiveCount, 1);
  assertEquals(quietSections.archiveParents.get(repoKey)?.project, root);
  assertEquals(quietSections.orphanArchives, []);

  // Attention-bearing archive of an inactive parent surfaces in orphanArchives only (zero duplication).
  const finishedArchived = {
    ...quietArchived,
    status: "finished" as const,
  };
  const attentionSections = projectSections([
    root,
    wt1,
    wt2,
    finishedArchived,
  ]);
  assertEquals(attentionSections.archiveParents.has(repoKey), false);
  assertEquals(attentionSections.orphanArchives, [finishedArchived]);
});
