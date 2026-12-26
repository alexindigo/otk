// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { SessionFact } from "@otk/contract";
import {
  compactionParts,
  messagePage,
  sessionFact,
  sessionPage,
} from "../history.ts";
import { encodeID } from "../ids.ts";
import { noFolder } from "../store.ts";

const id = (n: number) =>
  encodeID(`${n}`.repeat(8) + "-1111-4111-8111-111111111111");
const row = (n: number, updated: number, path = "/work"): SessionFact => ({
  id: id(n),
  updated,
  title: `Session ${n}`,
  workspace: { kind: "directory", path },
});

function stored(rows: SessionFact[]) {
  let read = 0;
  return {
    read: () => read,
    rows: (async function* () {
      for (const row of rows) {
        read++;
        yield await Promise.resolve(row);
      }
    })(),
  };
}

const ids = (items: readonly SessionFact[]) => items.map(({ id }) => id);

Deno.test("session metadata becomes a session, and an unknown folder stays unknown", () => {
  const info = {
    sessionId: "11111111-1111-4111-8111-111111111111",
    summary: "do\n  this",
    lastModified: 5,
    createdAt: 2,
    cwd: "/work",
  };
  assertEquals(sessionFact(info), {
    id: id(1),
    workspace: { kind: "directory", path: "/work" },
    nativeProject: "/work",
    title: "do this",
    created: 2,
    updated: 5,
    archived: false,
  });
  assertEquals(
    sessionFact({ ...info, customTitle: "Named", cwd: noFolder }).workspace,
    undefined,
  );
  assertEquals(sessionFact({ ...info, customTitle: "Named" }).title, "Named");
});

Deno.test("pages follow each other without gaps and stop reading when full", async () => {
  const rows = [row(1, 9), row(2, 8), row(3, 8), row(4, 1)].sort((a, b) =>
    b.updated! - a.updated! || (a.id < b.id ? 1 : -1)
  );
  const first = stored(rows);
  const page = await sessionPage({ limit: 2 }, first.rows);
  assertEquals(first.read(), 3);
  const next = await sessionPage(
    { limit: 2, cursor: page.cursor },
    stored(rows).rows,
  );
  assertEquals([...ids(page.items), ...ids(next.items)], ids(rows));
  assertEquals(next.cursor, undefined);
});

Deno.test("a page is limited to its folder and words", async () => {
  const rows = [row(1, 9, "/other"), row(2, 8), row(3, 7)];
  const workspace = { kind: "directory", path: "/work" };
  assertEquals(
    ids((await sessionPage({ workspace }, stored(rows).rows)).items),
    [id(2), id(3)],
  );
  assertEquals(
    ids((await sessionPage({ query: "ION 3" }, stored(rows).rows)).items),
    [id(3)],
  );
});

Deno.test("a session without a file yet is listed once", async () => {
  const page = await sessionPage({}, stored([row(1, 9)]).rows, [
    row(2, 10),
    row(1, 3),
  ]);
  assertEquals(ids(page.items), [id(2), id(1)]);
});

Deno.test("bad page requests are refused", async () => {
  await assertRejects(() => sessionPage({ limit: 0 }, stored([]).rows));
  await assertRejects(() => sessionPage({ cursor: "x" }, stored([]).rows));
  assertThrows(() => messagePage(3, "4"));
  assertThrows(() => messagePage(3, "x"));
});

Deno.test("message pages run from the newest back to the first", () => {
  assertEquals(messagePage(45), { start: 25, end: 45, older: "25" });
  assertEquals(messagePage(45, "25"), { start: 5, end: 25, older: "5" });
  assertEquals(messagePage(45, "5"), { start: 0, end: 5 });
});

Deno.test("a transcript is also read as it stood at each compaction", () => {
  const boundary = { type: "system", subtype: "compact_boundary" };
  const a = { type: "user" }, b = { type: "assistant" };
  assertEquals(compactionParts([a, b]), [[a, b]]);
  assertEquals(compactionParts([a, boundary, b, boundary]), [
    [a],
    [a, boundary, b],
    [a, boundary, b, boundary],
  ]);
});
