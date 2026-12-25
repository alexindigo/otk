// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import type { ItemEntry } from "../items.ts";
import { CodexError } from "../rpc.ts";
import {
  base64Bytes,
  imageData,
  imageKey,
  newestPrompts,
  promptParts,
  summaryComplete,
} from "../recall.ts";
import type { ObjectValue } from "../values.ts";
import { call, fixture, threadReplies } from "./fixture.ts";

const pixel = "data:image/png;base64,AAAA";
const user = (clientId: string, at: number, ...content: unknown[]) => ({
  type: "userMessage",
  id: `u-${clientId}`,
  clientId,
  startedAtMs: at,
  content: content.length ? content : [{ type: "text", text: clientId }],
});
const image = { type: "image", url: pixel };
const facts = { data: [], nextCursor: null };
const steer = {
  data: [{ record: { type: "steer", contentIndex: 0 } }],
  nextCursor: null,
};
type Turn = {
  id: string;
  status?: string;
  items: ReturnType<typeof user>[];
  metadata: unknown;
};
type Thread = {
  updated: number;
  archived?: boolean;
  legacy?: boolean;
  broken?: boolean;
  turns: Turn[];
};

/** Threads as Codex serves them; turns are newest first. */
async function recalling(threads: Record<string, Thread>) {
  function turnOf({ threadId, turnId }: ObjectValue) {
    const thread = threads[String(threadId)];
    if (thread.legacy) throw new CodexError(-32601);
    return thread.turns.find(({ id }) => id === turnId)!;
  }
  const f = fixture(threadReplies({
    "thread/list": (params) => ({
      data: Object.entries(threads)
        .filter(([, thread]) => !!thread.archived === params.archived)
        .sort(([, left], [, right]) => right.updated - left.updated)
        .map(([id, { updated, legacy }]) => ({
          id,
          cwd: "/w",
          updatedAt: updated,
          historyMode: legacy ? "legacy" : "paginated",
        })),
      nextCursor: null,
    }),
    // A summary has only the first prompt of a turn.
    "thread/turns/list": ({ threadId, itemsView }) => {
      const { broken, turns } = threads[String(threadId)];
      if (broken) throw new CodexError(-32600, "thread not loaded: b");
      return {
        data: turns.map((turn) => ({
          status: "completed",
          ...turn,
          items: itemsView === "summary" ? turn.items.slice(0, 1) : turn.items,
        })),
        nextCursor: null,
      };
    },
    "thread/items/list": (params) => ({
      data: turnOf(params).items.map((item) => ({ item })),
      nextCursor: null,
    }),
    "thread/items/read": (params) => ({
      data: turnOf(params).items.filter(({ id }) =>
        (params.itemIds as string[]).includes(id)
      ).map((item) => ({ item })),
    }),
  }));
  await f.start();
  const history = f.adapter.capabilities.history!;
  const workspace = { kind: "directory", path: "/w" };
  return {
    ...f,
    history,
    count: (method: string) =>
      f.server.methods().filter((name) => name === method).length,
    recall: async () => (await history.list!({ workspace }, call)).items,
  };
}
const inputs = (items: readonly { input: string }[]) =>
  items.map(({ input }) => input);

Deno.test("prompts come newest first across threads, with steered ones", async () => {
  const f = await recalling({
    a: {
      updated: 9,
      turns: [
        {
          id: "t2",
          items: [user("a2", 8000), user("steered", 8500)],
          metadata: steer,
        },
        { id: "t1", items: [user("a1", 2000)], metadata: facts },
      ],
    },
    b: {
      updated: 5,
      archived: true,
      turns: [{ id: "t3", items: [user("b1", 4000)], metadata: facts }],
    },
  });
  assertEquals(inputs(await f.recall()), ["steered", "a2", "b1", "a1"]);
  assertEquals(f.count("thread/items/list"), 1);
  await f.adapter.stop();
});

Deno.test("an unchanged thread is not read again, a changed one is", async () => {
  const threads: Record<string, Thread> = {
    a: {
      updated: 9,
      turns: [{ id: "t1", items: [user("a1", 2000)], metadata: facts }],
    },
  };
  const f = await recalling(threads);
  await f.recall();
  await f.recall();
  assertEquals(f.count("thread/turns/list"), 1);
  threads.a.updated = 12;
  threads.a.turns.unshift({
    id: "t2",
    items: [user("a2", 11000)],
    metadata: facts,
  });
  assertEquals(inputs(await f.recall()), ["a2", "a1"]);
  await f.adapter.stop();
});

Deno.test("a turn that can still be steered is read again", async () => {
  const threads: Record<string, Thread> = {
    a: {
      updated: 9,
      turns: [{
        id: "t1",
        status: "inProgress",
        items: [user("a1", 9000)],
        metadata: null,
      }],
    },
  };
  const f = await recalling(threads);
  assertEquals(inputs(await f.recall()), ["a1"]);
  threads.a.turns[0].items.push(user("steered", 9500));
  assertEquals(inputs(await f.recall()), ["steered", "a1"]);
  await f.adapter.stop();
});

Deno.test("a thread that cannot be read does not hide the others", async () => {
  const f = await recalling({
    b: { updated: 9, broken: true, turns: [] },
    a: {
      updated: 5,
      turns: [{ id: "t1", items: [user("a1", 2000)], metadata: facts }],
    },
  });
  assertEquals(inputs(await f.recall()), ["a1"]);
  assertEquals(f.logs, ["Skipped a Codex session in prompt history."]);
  await f.adapter.stop();
});

Deno.test("reading stops once older threads cannot matter", async () => {
  const turns = Array.from({ length: 60 }, (_, index) => ({
    id: `t${index}`,
    items: [user(`p${index}`, 900_000 - index * 1000)],
    metadata: facts,
  }));
  const f = await recalling({
    a: { updated: 900, turns },
    b: { updated: 800, turns: [turns[59]] },
  });
  const items = await f.recall();
  assertEquals([items.length, items[0].input, items[49].input], [
    50,
    "p0",
    "p49",
  ]);
  assertEquals(f.count("thread/turns/list"), 1);
  await f.adapter.stop();
});

Deno.test("an image is recalled by reference and sent again as it was", async () => {
  const f = await recalling({
    th: {
      updated: 9,
      turns: [{
        id: "t1",
        items: [user("m1", 2000, { type: "text", text: "Look" }, image)],
        metadata: facts,
      }],
    },
  });
  const [{ parts }] = await f.recall();
  const reference = {
    kind: "file",
    source: "history",
    name: "Image",
    mime: "image/png",
    size: 3,
    messageID: "m1",
    partID: "th:t1:u-m1:1",
  };
  assertEquals(parts, [{ kind: "text", text: "Look" }, reference]);
  const id = ids.encode("th");
  assertEquals(
    (await f.history.entry!({ id, message: "m1" }, call)).entry?.parts,
    parts,
  );
  const ref = { message: "m1", part: "th:t1:u-m1:1" };
  assertEquals(await f.history.attachments!({ refs: [ref] }, call), {
    items: [{
      ref,
      attachment: { name: "Image", mime: "image/png", dataBase64: "AAAA" },
    }],
  });
  await assertRejects(
    () => f.history.attachment!({ ref: { ...ref, message: "other" } }, call),
    AdapterFailure,
  );
  await f.adapter.capabilities.prompt!.send!({
    id,
    correlation: "m2",
    parts: [{ kind: "file", source: "history", ...ref }],
  }, call);
  assertEquals(
    f.server.received.find(({ method }) => method === "turn/start")?.params
      .input,
    [{ type: "image", url: pixel }],
  );
  await f.adapter.stop();
});

Deno.test("a thread in the older format serves its prompts and images too", async () => {
  const f = await recalling({
    th: {
      updated: 9,
      legacy: true,
      turns: [{
        id: "t1",
        items: [user("m1", 2000), user("m2", 3000, image)],
        metadata: null,
      }],
    },
  });
  const items = await f.recall();
  assertEquals(items.map(({ time }) => time), [3000, 2000]);
  assertEquals(items[0].parts[0].size, 3);
  await f.adapter.stop();
});

Deno.test("an unknown message has no entry, and recall loads no thread", async () => {
  const f = await recalling({
    th: {
      updated: 9,
      turns: [{ id: "t1", items: [user("m1", 2000)], metadata: facts }],
    },
  });
  assertEquals(
    await f.history.entry!({ id: ids.encode("th"), message: "x" }, call),
    {},
  );
  await f.recall();
  assertEquals(f.count("thread/resume"), 0);
  await f.adapter.stop();
});

Deno.test("only a summary with all its facts is complete", () => {
  assertEquals(
    [
      { metadata: facts },
      { metadata: null },
      { metadata: { ...facts, nextCursor: "more" } },
      { metadata: steer },
    ].map(summaryComplete),
    [true, false, false, false],
  );
});

Deno.test("a fork's copy of a prompt is the same prompt", () => {
  const prompt = (thread: string, clientId: string, time: number) => ({
    thread,
    turn: "t1",
    entry: {
      id: "u1",
      type: "userMessage",
      value: { clientId },
    } as ItemEntry,
    time,
  });
  assertEquals(
    newestPrompts([
      prompt("a", "one", 1),
      prompt("b", "two", 2),
      prompt("b", "one", 1),
    ]).map(({ thread, time }) => [thread, time]),
    [["b", 2], ["a", 1]],
  );
});

Deno.test("paths stay paths, and what cannot be sent again is left out", () => {
  const entry = {
    id: "u1",
    type: "userMessage",
    value: {
      content: [
        { type: "localImage", path: "/w/a.png" },
        image,
        { type: "skill", name: "x", path: "/s" },
      ],
    },
  };
  assertEquals(
    promptParts({ thread: "th", turn: "t1", entry }, () => undefined),
    [{ kind: "file", source: "path", path: "/w/a.png", label: "@/w/a.png" }],
  );
});

Deno.test("image references and data are read exactly", () => {
  assertEquals(imageKey("th:t1:a:b:2"), {
    thread: "th",
    turn: "t1",
    item: "a:b",
    index: 2,
  });
  assertThrows(() => imageKey("other"), AdapterFailure);
  assertEquals(imageData(pixel), { mime: "image/png", dataBase64: "AAAA" });
  assertEquals(imageData("https://x.org/a.png"), undefined);
  assertEquals(["AAAA", "AAA=", "AA=="].map(base64Bytes), [3, 2, 1]);
});
