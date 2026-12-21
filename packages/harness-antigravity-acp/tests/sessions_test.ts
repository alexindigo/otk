// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { listedSession, nativeList, session } from "../sessions.ts";

Deno.test("ACP lists valid sessions in order and remembers malformed rows", async () => {
  const first = { sessionId: "first", cwd: "/first" };
  const second = { sessionId: "second", cwd: "/second" };
  const malformed = [
    null,
    { cwd: "/missing-id" },
    { sessionId: "", cwd: "/empty-id" },
    { sessionId: "missing-directory" },
    { sessionId: "relative", cwd: "relative" },
    { sessionId: "nul", cwd: "/directory\0" },
  ];
  for (const row of malformed) assertEquals(listedSession(row), undefined);
  assertThrows(() => session(malformed[3]));
  const scan = { skipped: false };
  const rows = await Array.fromAsync(nativeList(
    ({ cursor }) =>
      Promise.resolve(
        cursor
          ? { sessions: [second], nextCursor: null }
          : { sessions: [first, ...malformed], nextCursor: "next" },
      ),
    undefined,
    scan,
  ));
  assertEquals(rows, [session(first), session(second)]);
  assertEquals(scan.skipped, true);
});

Deno.test("ACP rejects malformed session list envelopes and repeated cursors", async () => {
  for (
    const [reply, message] of [
      [{ sessions: {} }, "Invalid ACP session list"],
      [{ sessions: [], nextCursor: 1 }, "Invalid ACP session cursor"],
      [
        { sessions: [], nextCursor: "same" },
        "ACP session list did not advance",
      ],
    ] as const
  ) {
    await assertRejects(
      () => Array.fromAsync(nativeList(() => Promise.resolve(reply))),
      Error,
      message,
    );
  }
});
