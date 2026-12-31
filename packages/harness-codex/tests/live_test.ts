// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, TranscriptReport } from "@otk/contract";
import { liveOutputLimit } from "../items.ts";
import { LiveTurn, openItem } from "../live.ts";
import { turnMessages, turnView } from "../messages.ts";
import type { ObjectValue } from "../values.ts";
import { heldWork } from "./fixture.ts";

type Facts = Omit<TranscriptReport, "stream" | "session">;

function follow() {
  const facts: Facts[] = [], held = heldWork();
  const view = turnView({ id: "t1", status: "inProgress", startedAt: 1 }, 0)!;
  const turn = new LiveTurn(
    "th",
    view,
    (value) => facts.push(structuredClone(value)),
    held.defer,
  );
  const prompt = { type: "userMessage", id: "u1", clientId: "m1", content: [] };
  turn.itemStarted(prompt, 10);
  turn.itemCompleted(prompt, 10);
  return { turn, view, facts, held, take: () => facts.splice(0) };
}

const answer = (text = "", id = "a1") => ({ type: "agentMessage", id, text });
const command = (extra: ObjectValue = {}) => ({
  type: "commandExecution",
  id: "c1",
  command: "ls",
  status: "inProgress",
  ...extra,
});
const parts = (facts: Facts[]) =>
  facts.flatMap((value) => value.upsert?.parts ?? []).map(({ part }) => part);
const lastMessage = (facts: Facts[]): MessageFact =>
  facts.flatMap((value) => value.upsert?.messages ?? []).at(-1)!;

Deno.test("text is introduced empty, appended, then sealed", () => {
  const f = follow();
  f.take();
  f.turn.itemStarted(answer("known early"), 20);
  f.turn.textDelta("a1", "Hel");
  f.turn.textDelta("a1", "lo");
  f.turn.itemCompleted(answer("Hello"), 30);
  const key = { message: "codex:t1:reply:1", part: "t1:a1" };
  const facts = f.take();
  assertEquals(facts.slice(1), [
    {
      upsert: {
        parts: [{
          message: key.message,
          part: { kind: "text", id: key.part, synthetic: false },
        }],
      },
    },
    { append: [{ ...key, offset: 0, text: "Hel" }] },
    { append: [{ ...key, offset: 3, text: "lo" }] },
    { ended: [key], final: [{ key, kind: "text", text: "Hello" }] },
  ]);
  f.turn.finish({ status: "completed", completedAt: 1 }, 40);
  const end = lastMessage(f.take());
  assertEquals([end.terminal, end.parts[0].text], [true, "Hello"]);
});

Deno.test("what was reported live equals what history would show", () => {
  const f = follow();
  f.turn.itemStarted({ type: "reasoning", id: "r1", summary: ["x"] }, 11);
  f.turn.reasoningDelta("r1", "summary", 0, "Think");
  f.turn.reasoningDelta("r1", "summary", 1, "More");
  f.turn.itemCompleted(
    { type: "reasoning", id: "r1", summary: ["Think", "More"], content: [] },
    12,
  );
  f.turn.itemStarted(command(), 13);
  f.turn.itemCompleted(
    command({ status: "completed", exitCode: 0, aggregatedOutput: "x" }),
    14,
  );
  f.turn.finish({ status: "completed", completedAt: 1 }, 20);
  assertEquals(lastMessage(f.facts), turnMessages("th", f.view).at(-1)!);
});

Deno.test("text that was completed without being streamed still appears", () => {
  const f = follow();
  f.turn.itemStarted(answer(), 20);
  f.turn.textDelta("a1", "Hel");
  f.take();
  f.turn.itemCompleted(answer("Hello"), 30);
  assertEquals(f.take()[0].append?.[0], {
    message: "codex:t1:reply:1",
    part: "t1:a1",
    offset: 3,
    text: "lo",
  });
});

Deno.test("text that contradicts the stream asks for a new read", () => {
  const f = follow();
  f.turn.itemStarted(answer(), 20);
  f.turn.textDelta("a1", "Wrong");
  f.take();
  f.turn.itemCompleted(answer("Right"), 30);
  assertEquals(f.take()[0].repair, [{
    message: "codex:t1:reply:1",
    part: "t1:a1",
  }]);
});

Deno.test("command output is gathered into one bounded update", () => {
  const f = follow();
  f.turn.itemStarted(command(), 20);
  f.take();
  f.turn.outputDelta("c1", "a");
  f.turn.outputDelta("c1", "b");
  assertEquals([f.take().length, f.held.size], [0, 1]);
  f.held.run();
  assertEquals(parts(f.take()).map((part) => part.call?.output), ["ab"]);
  for (let n = 0; n < 5; n++) {
    f.turn.outputDelta("c1", "x".repeat(liveOutputLimit));
  }
  f.held.run();
  const [part] = parts(f.take());
  assertEquals([part.call?.output?.length, part.call?.outputTruncated], [
    liveOutputLimit,
    true,
  ]);
  f.turn.outputDelta("c1", "late");
  f.turn.itemCompleted(
    command({ status: "completed", aggregatedOutput: "" }),
    30,
  );
  f.turn.finish({ status: "completed" }, 40);
  assertEquals(f.held.size, 0);
});

Deno.test("a steer closes the answer it cut off, and late text is ignored", () => {
  const f = follow();
  f.turn.itemStarted(answer(), 20);
  f.turn.textDelta("a1", "Hold");
  f.take();
  f.turn.itemStarted(
    { type: "userMessage", id: "u2", clientId: "m2", content: [] },
    30,
  );
  const facts = f.take();
  assertEquals(facts[0].final?.[0].text, "Hold");
  assertEquals(facts[1].upsert?.messages?.[0].terminal, true);
  f.turn.textDelta("a1", " on");
  assertEquals(f.take().flatMap((value) => value.append ?? []), []);
  assertEquals([f.turn.prompt, f.turn.reply], ["m2", "codex:t1:reply:1"]);
});

Deno.test("a background command keeps a finished turn followed", () => {
  const f = follow();
  f.turn.itemStarted(command(), 20);
  f.turn.finish({ status: "completed", completedAt: 1 }, 30);
  assertEquals([f.turn.running, f.turn.following], [false, true]);
  assertEquals(lastMessage(f.take()).parts[0].call?.status, "running");
  f.turn.itemCompleted(command({ status: "completed", exitCode: 0 }), 50);
  assertEquals(f.turn.following, false);
  assertEquals(parts(f.take())[0].call?.status, "completed");
});

Deno.test("a stopped turn closes its open command", () => {
  const f = follow();
  f.turn.itemStarted(command(), 20);
  f.turn.finish({ status: "interrupted" }, 30);
  assertEquals([f.turn.following, f.view.completedAt], [false, 30]);
  const { parts: [part], interrupted } = lastMessage(f.facts);
  assertEquals([part.call?.status, part.call?.error, interrupted], [
    "error",
    "Interrupted",
    true,
  ]);
});

Deno.test("a growing patch and the turn's tokens reach the reply", () => {
  const f = follow();
  f.turn.itemStarted({ type: "fileChange", id: "p1", changes: [] }, 20);
  f.take();
  f.turn.itemChanged("p1", {
    changes: [{ path: "a", kind: { type: "add" }, diff: "x\n" }],
  });
  assertEquals(parts(f.take())[0].call?.files?.[0].additions, 1);
  const tokens = {
    input: 1,
    output: 2,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  f.turn.tokens(tokens);
  f.turn.finish({ status: "completed" }, 30);
  assertEquals(lastMessage(f.facts).tokens, tokens);
});

Deno.test("only streamed items start empty", () => {
  assertEquals(openItem(answer("x")), answer(""));
  assertEquals(openItem(command()), command());
});
