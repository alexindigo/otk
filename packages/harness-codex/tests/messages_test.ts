// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { turnMessages, turnView } from "../messages.ts";

const user = (id: string, clientId: string | null, at: number) => ({
  type: "userMessage",
  id,
  clientId,
  content: [{ type: "text", text: id }],
  startedAtMs: at,
  completedAtMs: at,
});
const said = (id: string, at: number) => ({
  type: "agentMessage",
  id,
  text: id,
  startedAtMs: at,
  completedAtMs: at + 1,
});
const command = (id: string, at: number, done?: number) => ({
  type: "commandExecution",
  id,
  command: "ls",
  status: done === undefined ? "inProgress" : "completed",
  startedAtMs: at,
  completedAtMs: done ?? null,
});

function messages(turn: Record<string, unknown>, position = 2) {
  return turnMessages("th", turnView({ id: "t1", ...turn }, position)!);
}

Deno.test("a turn is its prompt and one reply, ordered by position", () => {
  const [prompt, reply] = messages({
    status: "completed",
    startedAt: 1,
    completedAt: 2,
    items: [user("u1", "msg_1", 1100), said("a", 1200), said("b", 2500)],
  });
  assertEquals(
    [prompt.id, prompt.correlation, prompt.sourceOrder, prompt.time.created],
    ["msg_1", "msg_1", 20_000, 1100],
  );
  assertEquals(
    [reply.id, reply.replyTo, reply.sourceOrder, reply.terminal],
    ["codex:t1:reply:1", "msg_1", 20_001, true],
  );
  assertEquals(reply.time, { created: 1200, completed: 2501 });
  assertEquals(reply.parts.map(({ text }) => text), ["a", "b"]);
});

Deno.test("a prompt from another client gets an ID from its turn", () => {
  assertEquals(
    messages({ status: "completed", items: [user("u1", null, 1)] })[0].id,
    "codex:t1:u1",
  );
});

Deno.test("a steer ends the first reply and starts the next", () => {
  const rows = messages({
    status: "inProgress",
    items: [
      user("u1", "m1", 1),
      said("a", 2),
      user("u2", "m2", 5),
      said("b", 6),
    ],
  });
  assertEquals(
    rows.map(({ id, replyTo, terminal }) => [id, replyTo, terminal]),
    [
      ["m1", undefined, undefined],
      ["codex:t1:reply:1", "m1", true],
      ["m2", undefined, undefined],
      ["codex:t1:reply:2", "m2", undefined],
    ],
  );
});

Deno.test("a command that outlives a steer keeps its reply open until the turn ends", () => {
  const items = [user("u1", "m1", 1), command("c", 2), user("u2", "m2", 5)];
  const [, open] = messages({ status: "inProgress", items });
  assertEquals([open.terminal, open.parts[0].call?.status], [
    undefined,
    "running",
  ]);
  const [, cut] = messages({ status: "interrupted", items });
  assertEquals([cut.terminal, cut.parts[0].call?.status], [true, "error"]);
});

Deno.test("interrupted and failed turns say so even without any answer", () => {
  const items = [user("u1", "m1", 7)];
  const stopped = messages({ status: "interrupted", items })[1];
  assertEquals(
    [stopped.interrupted, stopped.terminal, stopped.time, stopped.parts],
    [true, true, { created: 7, completed: 7 }, []],
  );
  const failed = messages({
    status: "failed",
    error: { message: "No quota" },
    items,
  })[1];
  assertEquals(failed.error, { kind: "native", message: "No quota" });
  assertEquals(
    messages({ status: "failed", items })[1].error?.message,
    "Codex could not finish this turn.",
  );
  assertEquals(messages({ status: "completed", items }).length, 1);
});

Deno.test("a manual compaction is a boundary, not a reply", () => {
  const compaction = {
    type: "contextCompaction",
    id: "c1",
    startedAtMs: 3,
    completedAtMs: 4,
  };
  for (const status of ["completed", "interrupted"]) {
    const rows = messages({ status, items: [compaction] });
    assertEquals(rows.map(({ role, origin }) => [role, origin]), [
      ["context", "compaction"],
    ]);
  }
  const inside = messages({
    status: "completed",
    items: [user("u1", "m1", 1), said("a", 2), compaction, said("b", 5)],
  });
  assertEquals(inside.length, 2);
  assertEquals(inside[1].parts.map(({ kind }) => kind), [
    "text",
    "external",
    "text",
  ]);
});

Deno.test("a turn without an ID is not shown", () => {
  assertEquals(turnView({ status: "completed" }, 0), undefined);
});
