// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SessionsListInput } from "@otk/contract";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import {
  childSessions,
  namedSessions,
  sessionFact,
  sessionPage,
  threadTitle,
} from "../sessions.ts";
import type { ObjectValue } from "../values.ts";

const thread = (id: string, extra: ObjectValue = {}) => ({
  id,
  cwd: "/w",
  preview: `About ${id}`,
  createdAt: 1,
  updatedAt: 2,
  ...extra,
});

/** Two native lists; a cursor is an offset into the one asked for. */
function native(live: string[], archived: string[]) {
  const calls: ObjectValue[] = [];
  return {
    calls,
    read(_method: string, params: ObjectValue) {
      calls.push(params);
      const named = params.includedThreadIds as string[] | undefined;
      const rows = (params.archived ? archived : live)
        .filter((id) => !named || named.includes(id));
      const start = Number(params.cursor ?? 0);
      const end = start + Number(params.limit);
      return Promise.resolve({
        data: rows.slice(start, end).map((id) => thread(id)),
        nextCursor: end < rows.length ? String(end) : null,
      });
    },
  };
}

async function walk(source: ReturnType<typeof native>, limit: number) {
  const pages: string[][] = [];
  let cursor: SessionsListInput["cursor"];
  do {
    const page = await sessionPage(source.read, { limit, cursor });
    pages.push(
      page.items.map(({ id, archived }) =>
        `${ids.decode(id)}${archived ? "*" : ""}`
      ),
    );
    cursor = page.cursor;
  } while (cursor);
  return pages;
}

Deno.test("a thread becomes a session with its own values only", () => {
  assertEquals(
    sessionFact(
      thread("a", {
        parentThreadId: "p",
        modelProvider: "openai",
        model: "m",
        reasoningEffort: "high",
      }),
      true,
    ),
    {
      id: ids.encode("a"),
      workspace: { kind: "directory", path: "/w" },
      nativeProject: "/w",
      title: "About a",
      parentID: ids.encode("p"),
      created: 1000,
      updated: 2000,
      archived: true,
      selection: { model: { provider: "openai", model: "m" }, variant: "high" },
    },
  );
});

Deno.test("titles prefer the given name and stay one short line", () => {
  assertEquals(threadTitle({ name: "Named", preview: "p" }), "Named");
  assertEquals(threadTitle({ name: null, preview: "first\nsecond" }), "first");
  assertEquals(threadTitle({ preview: " " }), "Untitled session");
  assertEquals(threadTitle({ preview: "x".repeat(300) }).length, 120);
});

Deno.test("pages cover live threads first, then archived ones, without gaps", async () => {
  const source = native(["a", "b", "c"], ["d", "e"]);
  assertEquals(await walk(source, 2), [["a", "b"], ["c", "d*"], ["e*"]]);
  assertEquals(await walk(source, 3), [["a", "b", "c"], ["d*", "e*"]]);
  assertEquals(await walk(native([], []), 2), [[]]);
});

Deno.test("the list names every provider and source it wants", async () => {
  const source = native(["a"], []);
  await sessionPage(source.read, {
    workspace: { kind: "directory", path: "/w" },
    rootsOnly: true,
    query: "x",
  });
  await sessionPage(source.read, { parentID: ids.encode("p") });
  const [roots, , children] = source.calls;
  assertEquals(
    [roots.cwd, roots.searchTerm, roots.modelProviders],
    ["/w", "x", []],
  );
  assertEquals((roots.sourceKinds as string[]).includes("subAgent"), false);
  assertEquals(children.parentThreadId, "p");
  assertEquals((children.sourceKinds as string[]).includes("subAgent"), true);
});

Deno.test("a cursor belongs to the list it came from", async () => {
  const source = native(["a", "b"], []);
  const { cursor } = await sessionPage(source.read, { limit: 1 });
  for (const input of [{ cursor, query: "x" }, { cursor: "?" }, { limit: 0 }]) {
    await assertRejects(() => sessionPage(source.read, input), AdapterFailure);
  }
});

Deno.test("named threads are found in either list, a hundred at a time", async () => {
  const source = native(["a"], ["b"]);
  const found = await namedSessions(source.read, [
    ids.encode("a"),
    ids.encode("b"),
    ids.encode("a"),
    "agyv1-x" as ReturnType<typeof ids.encode>,
    ids.encode("gone"),
  ]);
  assertEquals(found.map(({ id }) => ids.decode(id)), ["a", "b"]);
  const many = Array.from({ length: 150 }, (_, n) => ids.encode(`t${n}`));
  source.calls.length = 0;
  await namedSessions(source.read, many);
  assertEquals(
    source.calls.map((call) => (call.includedThreadIds as string[]).length),
    [100, 100, 50, 50],
  );
});

Deno.test("children are read to the last page", async () => {
  const many = Array.from({ length: 250 }, (_, n) => `c${n}`);
  const rows = await childSessions(native(many, []).read, ids.encode("p"));
  assertEquals(rows.length, 250);
});
