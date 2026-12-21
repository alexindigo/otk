// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { SessionHierarchy } from "../../../core/index/session-hierarchy.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import { IndexStore } from "../../../core/index/store.ts";
import {
  type HierarchySession,
  projectSessionHierarchy,
  type SessionMetadata,
  type TaskRecord,
} from "@otk/protocol";
import type { SessionIdentity } from "@otk/harness";

Deno.test("checkout anchors and legacy helper records cannot partition a task", () => {
  const owner = new SessionHierarchy(), identity = new ProjectIdentity();
  const tasks: TaskRecord[] = [{
    id: "task",
    name: "Parent task",
    directory: "/repo",
    order: 0,
    sessions: ["root"],
  }];
  owner.configure(identity, () => tasks, (id) => id === "leaf");
  owner.reset([
    { id: "root", directory: "/repo" },
    { id: "child", directory: "/tree", parentID: "root" },
    { id: "leaf", directory: "/tree", parentID: "child" },
  ]);
  assertEquals(owner.node("leaf")?.anchorID, "child");
  assertEquals(owner.node("leaf")?.membership, {
    kind: "assigned",
    taskID: "task",
    taskDirectory: "/repo",
    rootID: "root",
  });
  tasks.push({
    ...tasks[0],
    id: "near",
    directory: "/tree",
    sessions: ["child"],
  });
  owner.invalidate();
  assertEquals(owner.node("leaf")?.taskID, "task");
  assertEquals(owner.members("task"), ["root", "child", "leaf"]);
  assertEquals(owner.members("near"), []);
  assertEquals(owner.identity("leaf")?.parentID, "child");
  assertEquals(owner.identity("root")?.parentID, undefined);
  assertEquals(owner.ancestors("leaf"), ["child", "root"]);
});

Deno.test("protocol 29 retains the unassigned wire marker without changing hierarchy admission", async () => {
  const owner = new SessionHierarchy();
  owner.configure(new ProjectIdentity(), () => [], () => true);
  const child = { id: "child", directory: "/tree", parentID: "parent" };
  owner.entry(child);
  assertEquals(owner.node("child")?.ancestry, "unresolved");
  assertEquals(owner.node("child")?.membership, { kind: "pending" });
  assertEquals(owner.node("child")?.rootID, undefined);
  assertEquals(owner.node("child")?.anchorID, "child");
  const reads: string[][] = [];
  await owner.prepare([child], (ids) => {
    reads.push([...ids]);
    return Promise.resolve([{ id: "parent", directory: "/repo" }]);
  });
  assertEquals(reads, [["parent"]]);
  assertEquals(owner.node("child")?.rootID, "parent");
  assertEquals(JSON.parse(JSON.stringify(owner.node("child")?.membership)), {
    kind: "unassigned",
    rootID: "parent",
    visibility: "legacy",
  });
  owner.remove("parent");
  assertEquals(owner.node("child")?.mandatory, true);
  assertEquals(owner.node("child")?.ancestry, "unresolved");
  assertEquals(owner.node("child")?.rootID, undefined);
  owner.entry({ id: "parent", directory: "/tree", parentID: "child" });
  assertEquals(owner.node("child")?.ancestry, "cyclic");
  assertEquals(owner.node("child")?.rootID, undefined);
  assertEquals(owner.node("child")?.familyID, owner.node("parent")?.familyID);
  assertEquals(owner.node("child")?.anchorID, "child");
});

Deno.test("hierarchy uses PH1 checkout membership without changing exact locations", () => {
  const owner = new SessionHierarchy(), identity = new ProjectIdentity();
  identity.learn([{
    directory: "/tree/src",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    topology: {
      repoID: "p",
      canonicalRoot: "/repo",
      leafDirectory: "/tree",
      parentDirectory: "/repo",
    },
  }]);
  const tasks: TaskRecord[] = [{
    id: "local",
    name: "Local",
    directory: "/tree",
    sessions: ["root"],
    order: 0,
  }];
  owner.configure(identity, () => tasks, () => false);
  owner.reset([
    { id: "root", directory: "/tree", projectID: "p" },
    { id: "child", directory: "/tree/src", projectID: "p", parentID: "root" },
  ]);
  assertEquals(owner.node("child")?.projectDirectory, "/tree");
  assertEquals(owner.node("child")?.taskID, "local");
  assertEquals(owner.node("child")?.anchorID, "root");
});

Deno.test("a keyed move cannot retain a repository identity from the old directory", () => {
  const owner = new SessionHierarchy(), identity = new ProjectIdentity();
  identity.learn([{
    directory: "/repo",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    topology: { repoID: "old", canonicalRoot: "/repo", leafDirectory: "/repo" },
  }]);
  owner.configure(identity, () => [], () => false);
  owner.entry({ id: "root", directory: "/repo", projectID: "old" });
  owner.entry({
    id: "child",
    directory: "/repo",
    projectID: "old",
    parentID: "root",
  });
  // The narrow identities port intentionally has no native project ID. A move
  // must retire that directory's old identity until fresh metadata supplies it.
  owner.entry({
    id: "child",
    directory: "/repo/nested-new-repo",
    parentID: "root",
  });
  assertEquals(owner.node("child")?.projectDirectory, "/repo/nested-new-repo");
  assertEquals(owner.node("child")?.rootID, "root");
  assertEquals(owner.node("child")?.anchorID, "child");
});

for (const input of ["learn", "remember"] as const) {
  Deno.test(`hierarchy consumes the identity revision after direct ${input} without another entry publication`, () => {
    const owner = new SessionHierarchy(), identity = new ProjectIdentity();
    identity.learn([{
      directory: "/repo",
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "p",
        canonicalRoot: "/repo",
        recordedRoot: "/repo",
      }],
    }]);
    owner.configure(identity, () => [], () => false);
    owner.reset([{ id: "root", directory: "/tree", projectID: "p" }, {
      id: "child",
      directory: "/tree/src",
      projectID: "p",
      parentID: "root",
    }]);
    assertEquals(owner.node("child")?.projectDirectory, "/tree/src");
    assertEquals(owner.node("child")?.anchorID, "child");
    if (input === "remember") identity.remember("/tree/src", "p", "/tree");
    else {identity.learn([{
        directory: "/tree/src",
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        identities: [{
          source: "native",
          repoID: "p",
          canonicalRoot: "/repo",
          recordedRoot: "/tree",
        }],
      }]);}
    assertEquals(owner.project("/tree/src", "p"), "/tree");
    assertEquals(owner.node("child")?.projectDirectory, "/tree");
    assertEquals(owner.node("child")?.anchorID, "root");
  });
}

for (const publication of ["replacement", "removal", "reset"] as const) {
  Deno.test(`bounded ancestry cannot overwrite a newer ${publication}`, async () => {
    const owner = new SessionHierarchy();
    const child = { id: "child", directory: "/tree", parentID: "parent" };
    const held = Promise.withResolvers<SessionIdentity[]>();
    const reads: string[][] = [];
    const pending = owner.prepare([child], (ids) => {
      reads.push([...ids]);
      return held.promise;
    });
    assertEquals(reads, [["parent"]]);
    if (publication === "replacement") {
      owner.entry({ id: "parent", directory: "/new" });
    } else if (publication === "removal") owner.remove("parent");
    else owner.reset([child]);
    held.resolve([{ id: "parent", directory: "/obsolete" }]);
    await pending;
    assertEquals(
      owner.node("parent")?.projectDirectory,
      publication === "replacement" ? "/new" : undefined,
    );
    assertEquals(
      owner.node("child")?.ancestry,
      publication === "replacement" ? "complete" : "unresolved",
    );
  });
}

Deno.test("catalog row observers project only admitted ancestry and reuse the task index", () => {
  const index = new IndexStore();
  const placements: string[] = [];
  const identity = new (class extends ProjectIdentity {
    override leaf(directory: string, repoID?: string): string {
      placements.push(directory);
      return super.leaf(directory, repoID);
    }
  })();
  const row = (id: string, directory: string): SessionMetadata => ({
    id,
    directory,
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const root = row("tstv1-root", "/repo");
  const parent = { ...row("tstv1-parent", "/tree"), parentID: root.id };
  const child = { ...row("tstv1-child", "/tree"), parentID: parent.id };
  let taskReads = 0;
  const hierarchy = index.hierarchy;
  hierarchy.configure(identity, () => [{
    id: "task",
    name: "Task",
    directory: root.directory,
    order: 0,
    get sessions() {
      taskReads++;
      return [root.id];
    },
  }], () => false);
  index.resetMetadata([
    root,
    ...Array.from(
      { length: 256 },
      (_, i) => row(`tstv1-unrelated-${i}`, "/unrelated"),
    ),
  ]);
  const observed: string[] = [];
  const stop = index.observe(({ id }) => {
    observed.push(id);
    const node = hierarchy.node(child.id);
    if (id === child.id) {
      assertEquals(index.snapshotEntry(parent.id), undefined);
      assertEquals(index.descendants(root.id), new Set([root.id]));
      assertEquals(hierarchy.node(parent.id), undefined);
      assertEquals(node?.membership, { kind: "pending" });
      assertEquals(node?.anchorID, child.id);
    } else {
      assertEquals(node?.membership, {
        kind: "assigned",
        rootID: root.id,
        taskID: "task",
        taskDirectory: root.directory,
      });
      assertEquals(node?.anchorID, parent.id);
    }
  });
  index.upsertCatalog([child, parent]);
  stop();
  assertEquals(observed, [child.id, parent.id]);
  assertEquals(placements, ["/tree", "/tree", "/tree", "/repo"]);
  assertEquals(taskReads, 1);
  assertEquals(hierarchy.members("task"), [root.id, child.id, parent.id]);
  assertEquals(taskReads, 1);
});

Deno.test("keyed and bulk hierarchy agree across ancestry and task changes", () => {
  const owner = new SessionHierarchy(), identity = new ProjectIdentity();
  const root = { id: "root", directory: "/repo" };
  const child = { id: "child", directory: "/tree", parentID: "parent" };
  const parent = { id: "parent", directory: "/tree", parentID: root.id };
  const tasks: TaskRecord[] = [{
    id: "first",
    name: "First",
    directory: "/repo",
    sessions: [root.id],
    order: 1,
  }, {
    id: "second",
    name: "Second",
    directory: "/tree",
    sessions: [root.id, child.id],
    order: 0,
  }];
  let mandatory = false;
  owner.configure(identity, () => tasks, (id) => mandatory && id === child.id);
  const verify = (rows: HierarchySession[]) => {
    const bulk = projectSessionHierarchy(rows, tasks, {
      project: (directory, repoID) => identity.leaf(directory, repoID),
      mandatory: (id) => mandatory && id === child.id,
    });
    for (const task of tasks) {
      const assigned = rows.filter(({ id }) =>
        bulk.get(id)?.taskID === task.id
      );
      assertEquals(owner.members(task.id), assigned.map(({ id }) => id));
    }
    for (const { id } of rows) assertEquals(owner.node(id), bulk.get(id));
  };
  owner.reset([child, root]);
  verify([child, root]);
  owner.entry(parent);
  verify([child, root, parent]);
  mandatory = true;
  assertEquals(owner.node(child.id)?.mandatory, true);
  tasks.shift();
  owner.invalidate();
  assertEquals(owner.members("first"), []);
  verify([child, root, parent]);
  const cyclic = { ...parent, parentID: child.id };
  owner.entry(cyclic);
  verify([child, root, cyclic]);
  owner.remove(parent.id);
  verify([child, root]);
});
