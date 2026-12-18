// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type Harness,
  type HarnessCore,
  markSessionNotFound,
} from "@otk/harness";
import type { RpcResult, SessionMetadata, TaskRecord } from "@otk/protocol";
import type { Seen, Tasks } from "@otk/store";
import { registerInboxTasks } from "../../../core/features/inbox-tasks.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";

const root = "tstv1-root";
const helper = "tstv1-helper";
const fallback = "tstv1-fallback";
const missing = "tstv1-missing";
const directory = "/checkout";

function metadata(id: string, parentID?: string): SessionMetadata {
  return {
    id,
    parentID,
    directory,
    projectID: "project",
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
  };
}

function tombstone(index: IndexStore, row: SessionMetadata): void {
  index.upsertMetadata(row);
  index.applyDigest({
    id: row.id,
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: { at: 2, how: "provider" },
  });
}

test("task destinations publish only the chosen leaf and recheck live selection", async function chosenLeafPublication() {
  const index = new IndexStore();
  const task: TaskRecord = {
    id: "task",
    name: "Task",
    order: 0,
    directory,
    sessions: [root],
    reopenSession: fallback,
  };
  const tasks = new Map([[task.id, task]]);
  const opened = new Map([[helper, 1], [fallback, 1]]);
  index.hierarchy.configure(new ProjectIdentity(), () => [task], () => false);
  const leaf = metadata(helper, root);
  index.upsertMetadata(metadata(root));
  index.hierarchy.entry(metadata(fallback, root));

  const calls: string[] = [];
  let beforePublish: (id: string) => void = () => {};
  const getSession: HarnessCore["getSession"] = (id, _signal, purpose) => {
    assertEquals(purpose, "destination");
    calls.push(id);
    if (id === missing) {
      return Promise.reject(markSessionNotFound(new Error("Native missing")));
    }
    const row = metadata(id, root);
    beforePublish(id);
    index.upsertMetadata(row);
    return Promise.resolve({ ...row, time: { created: 1, updated: 1 } });
  };
  const rpc = new RpcRegistry({
    core: {
      identities: (ids: string[]) =>
        Promise.resolve(ids.filter((id) => id === helper).map(() => leaf)),
      getSession,
    },
  } as unknown as Harness, undefined);
  registerInboxTasks(
    rpc,
    {} as { tasks: Tasks; seen: Seen },
    () => "local",
    () => [],
    {
      index,
      tasks,
      taskProjection() {
        throw new Error("Destination reads do not project a task write");
      },
      opened: new Map([["local", opened]]),
      directory: () => directory,
    },
  );
  const destination = (id: string) =>
    rpc.dispatch("tasks.destination", { sessionID: id }) as Promise<
      RpcResult<"tasks.destination">
    >;
  const select = () =>
    rpc.dispatch("tasks.select", { id: task.id, preferred: helper }) as Promise<
      RpcResult<"tasks.select">
    >;

  assertEquals(await destination(missing), null);
  index.hierarchy.entry(metadata(missing, root));
  assertEquals(await destination(missing), null);
  assertEquals((await destination(helper))?.hierarchy.rootID, root);
  assertEquals(index.getMetadata(helper)?.title, helper);
  assertEquals(index.getMetadata(fallback), undefined);
  assertEquals((await select())?.sessionID, helper);
  assertEquals(calls, [missing, helper]);

  index.remove(helper);
  beforePublish = (id) => {
    if (id === helper) opened.delete(helper);
  };
  const selected = await select();
  assertEquals(selected?.sessionID, fallback);
  assertEquals(index.getMetadata(fallback)?.title, fallback);
  assertEquals(calls, [missing, helper, helper, fallback]);

  tombstone(index, leaf);
  assertEquals((await destination(helper))?.deleted, true);
  assertEquals(calls, [missing, helper, helper, fallback]);
});
