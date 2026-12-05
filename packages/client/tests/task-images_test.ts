// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTaskImages } from "../task-images.ts";
import type { TaskMember } from "../task-navigation.ts";
import type { TaskImageItem } from "@otk/protocol";
import { createState } from "../state.ts";

Deno.test("Task images order, page, step and dispose through one owner", async () => {
  const tile = (n: number): TaskImageItem => ({
    source: "attached",
    messageID: `m${n}`,
    partID: "file:0",
    created: n,
    name: "png",
    mime: "image/png",
  });
  const member = (id: string, state: TaskMember["lamp"]["state"]) => ({
    id,
    lamp: { state },
    title: id,
    required: true,
  });
  const model = createTaskImages({
    read: ({ sessions }, signal) => {
      latest = signal;
      return Promise.resolve(
        sessions.map(({ id, before }) => ({
          id,
          complete: true,
          count: id === "0" ? 0 : id === "2" ? 2 : 1,
          items: id === "0" ? [] : [tile(before ? 10 : Number(id))],
          ...(id === "2" && !before
            ? { next: [2, "m2", "file:0"] as [number, string, string] }
            : {}),
        })),
      );
    },
  });
  let latest!: AbortSignal;
  await model.load([
    member("1", "working"),
    member("2", "blocked"),
    member("3", "finished"),
    member("5", "working"),
    member("0", "none"),
  ]);
  assertEquals(model.sequence().map((p) => p.group.id), ["2", "3", "5", "1"]);
  model.select(model.sequence()[0]);
  await model.step(1);
  assertEquals(model.state.selected?.item.messageID, "m10");
  await model.step(1);
  assertEquals(model.state.selected?.group.id, "3");
  await model.step(-1);
  assertEquals(model.state.selected?.item.messageID, "m10");
  assertEquals(model.position(), { index: 2, total: 5 });
  model.dispose();
  assertEquals(latest.aborted, true);
});

Deno.test("Task image source and file-name intents retire stale reads and remain invocation-current with deferred bindings", async () => {
  const requests: {
    source: string;
    filter?: string;
    signal: AbortSignal;
    resolve(value: []): void;
  }[] = [];
  const model = createTaskImages({
    factory: (initial) => {
      const store = createState(initial);
      return {
        ...store,
        update: (change) => queueMicrotask(() => store.update(change)),
      };
    },
    read: (query, signal) =>
      new Promise<[]>((resolve) =>
        requests.push({ ...query, signal, resolve })
      ),
  });
  const member: TaskMember = {
    id: "one",
    title: "One",
    lamp: { state: "none" },
    required: false,
  };
  const original = model.load([member]);
  const agent = model.source("tool");
  assertEquals(requests[0].signal.aborted, true);
  assertEquals(requests[1].source, "tool");
  const filtered = model.filter(" SCREEN ");
  assertEquals(requests[1].signal.aborted, true);
  assertEquals([requests[2].source, requests[2].filter], ["tool", "SCREEN"]);
  requests[0].resolve([]);
  requests[1].resolve([]);
  requests[2].resolve([]);
  await Promise.all([original, agent, filtered]);
  assertEquals(model.state.source, "tool");
  assertEquals(model.state.filter, " SCREEN ");
  model.dispose();
  assertEquals(requests[2].signal.aborted, true);
});

Deno.test("Task image failed page cannot skip unseen images in dialog order", async () => {
  const retryCursors: unknown[] = [];
  const model = createTaskImages({
    read: (query) => {
      const cursor = query.sessions[0].before;
      if (cursor) {
        retryCursors.push(structuredClone(query));
        return Promise.reject(new Error("Unavailable"));
      }
      return Promise.resolve(query.sessions.map(({ id }) => ({
        id,
        count: 2,
        complete: true,
        next: [1, "m", "file:0"],
        items: [{
          messageID: "m",
          partID: "file:0",
          source: "attached",
          name: "p.png",
          mime: "image/png",
          created: 1,
        }],
      })));
    },
  });
  await model.load(
    ["a", "b"].map((id) => ({
      id,
      title: id,
      lamp: { state: "none" },
      required: false,
    })),
  );
  model.select(model.sequence()[0]);
  await model.step(1);
  assertEquals(model.state.selected?.group.id, "a");
  const group = model.groups().find(({ id }) => id === "a");
  const paging = group?.paging;
  assertEquals(paging?.tag, "failed");
  if (paging?.tag === "failed") paging.cause.action!.run();
  assertEquals(retryCursors.length, 2);
  assertEquals(retryCursors[0], retryCursors[1]);
  model.dispose();
});
