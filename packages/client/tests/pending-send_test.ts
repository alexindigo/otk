// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { createTranscriptProjection } from "../transcript-projection.ts";
import type {
  AssistantMessage,
  ContextMessage,
  UserMessage,
} from "@otk/protocol";

const message = (id = "msg_send"): UserMessage => ({
  id,
  sessionID: "opcv2-session",
  role: "user",
  time: { created: 10 },
  parts: [{
    id: "local:text",
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Hello" }] }],
  }],
});
const intent = { clientID: "tab", key: "send-request", window: "window" };
const answer = (
  id: string,
  replyTo: string,
  sourceOrder: number,
): AssistantMessage => ({
  id,
  sessionID: "opcv2-session",
  role: "assistant",
  replyTo,
  sourceOrder,
  time: { created: 20, completed: 21 },
  model: { provider: "test", model: "test" },
  agent: "build",
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  parts: [],
});

Deno.test("send immediately owns one pending entry then commits that same identity", () => {
  const p = createTranscriptProjection();
  p.send({ intent, message: message(), phase: "pending" });
  const keys = p.state.replyIDs;
  assertEquals(keys.length, 1);
  assertEquals(p.committed("msg_send"), false);
  assertEquals(p.state.repliesByID[keys[0]].send?.phase, "pending");
  p.apply({
    op: "message.upsert",
    message: { ...message(), time: { created: 20 } },
  });
  assertEquals(p.state.replyIDs, keys);
  assertEquals(p.state.repliesByID[keys[0]].send?.phase, "committed");
  assertEquals(p.committed("msg_send"), true);
  assertEquals(p.state.messagesByID.msg_send.sourceOrder, undefined);
  assertEquals(p.state.messagesByID.msg_send.time.created, 20);
});

Deno.test("agent decoration cannot commit local input or suppress definite refusal", () => {
  for (const phase of ["pending", "failed"] as const) {
    const p = createTranscriptProjection();
    p.send({ intent, message: { ...message(), agent: "build" }, phase });
    p.apply({ op: "agent.colors", colors: { build: "#123456" } });
    assertEquals(p.committed("msg_send"), false);
    assertEquals(p.entry("msg_send")?.send?.phase, phase);
    assertEquals(
      p.state.messagesByID.msg_send.role === "user" &&
        p.state.messagesByID.msg_send.agentColor,
      "#123456",
    );
    p.send({ intent, message: message(), phase: "failed" });
    assertEquals(p.entry("msg_send")?.send?.phase, "failed");
  }
});

Deno.test("pre-dispatch refusal removes only a local send, never native identity evidence", () => {
  const p = createTranscriptProjection();
  p.send({ intent, message: message(), phase: "pending" });
  p.cancelSend("msg_send");
  assertEquals(p.state.replyIDs, []);
  assertEquals(p.entry("msg_send"), undefined);
  p.send({ intent, message: message(), phase: "pending" });
  p.apply({ op: "message.upsert", message: message() });
  p.cancelSend("msg_send");
  assertEquals(p.entry("msg_send")?.send?.phase, "committed");
  assertEquals(p.committed("msg_send"), true);
});

Deno.test("failure and explicit Retry update the same transcript entry", () => {
  const p = createTranscriptProjection();
  const entry = { intent, message: message(), phase: "pending" as const };
  p.send(entry);
  p.send({
    ...entry,
    phase: "failed",
    feedback: { kind: "error", text: "Unavailable" },
  });
  assertEquals(p.entry("msg_send")?.send?.phase, "failed");
  p.send(entry);
  assertEquals(p.state.replyIDs, [intent.key]);
  assertEquals(p.entry("msg_send")?.send?.phase, "pending");
});

Deno.test("reconnect replacement preserves unresolved sends and reconciles native before acknowledgement", () => {
  const p = createTranscriptProjection();
  p.send({ intent, message: message(), phase: "pending" });
  p.reset([message("other")]);
  assertEquals(p.state.replyIDs.includes(intent.key), true);
  p.reset([{ ...message(), parts: [] }]);
  assertEquals(p.state.replyIDs, [intent.key]);
  assertEquals(p.entry("msg_send")?.send?.phase, "committed");
  assertEquals(p.state.messagesByID.msg_send.parts.length, 1);
  p.apply({
    op: "part.upsert",
    messageID: "msg_send",
    part: { ...message().parts[0], id: "native:text" },
  });
  assertEquals(p.state.messagesByID.msg_send.parts.map((p) => p.id), [
    "native:text",
  ]);
});

Deno.test("local sends retain native sequence-space placement and their own causal replies", () => {
  const p = createTranscriptProjection();
  p.reset([{ ...message("earlier"), sourceOrder: 40 }]);
  p.send({ intent, message: message(), phase: "pending" });
  const second = { ...intent, key: "next-send" };
  p.send({ intent: second, message: message("next"), phase: "pending" });
  p.apply({ op: "message.upsert", message: { ...message(), sourceOrder: 41 } });
  p.apply({
    op: "message.upsert",
    message: answer("reply", "msg_send", 42),
  });
  assertEquals(p.state.replyIDs, [
    "earlier",
    intent.key,
    "reply:msg_send",
    second.key,
  ]);
  p.apply({
    op: "message.upsert",
    message: { ...message("next"), sourceOrder: 43 },
  });
  assertEquals(p.state.replyIDs, [
    "earlier",
    intent.key,
    "reply:msg_send",
    second.key,
  ]);
});

for (const admission of ["reconcile", "reset", "merge", "live"] as const) {
  Deno.test(`restored send takes native chronology after compaction (${admission})`, () => {
    const p = createTranscriptProjection();
    const first = { ...message("first"), sourceOrder: 20 };
    const firstReply = answer("first-reply", first.id, 21);
    const compact: ContextMessage = {
      id: "compact",
      sessionID: first.sessionID,
      role: "context",
      sourceOrder: 22,
      time: { created: 30 },
      parts: [{
        kind: "external",
        id: "compact-part",
        name: "opencode-v2/compaction",
        activity: {
          kindLabel: "Compaction",
          title: "Session compacted",
          layout: "boundary",
          category: "compaction",
          tone: "normal",
        },
      }],
    };
    const next = { ...message(), sourceOrder: 23 };
    const control: ContextMessage = {
      ...compact,
      id: "control",
      sourceOrder: 24,
      parts: [],
    };
    const nextReply = answer("next-reply", next.id, 25);
    const lastReply = answer("next-step", next.id, 26);
    const restored = { intent, message: message(), phase: "pending" as const };

    // Reload restores the send before its first authoritative transcript page.
    p.send(restored);
    const key = p.entry(next.id)!.key;
    p.reconcile([first, firstReply, compact, control]);
    const earlier = p.entry(firstReply.id);
    // This reply was delivered before the header for its own prompt.
    const append = p.state.appendRevision;
    p.apply({ op: "message.upsert", message: nextReply });
    assertEquals(p.state.appendRevision, append + 1);

    if (admission === "reset") {
      p.reset([first, firstReply, compact, control, nextReply, next]);
    } else if (admission === "live") {
      p.apply({
        op: "part.upsert",
        messageID: next.id,
        part: { ...next.parts[0], id: "native:early" },
      });
      assertEquals(p.entry(next.id)?.send?.phase, "committed");
      p.apply({ op: "message.upsert", message: next });
    } else p[admission]([next]);

    p.apply({ op: "message.upsert", message: lastReply });
    assertEquals(p.state.records.keys, [
      first.id,
      `reply:${first.id}`,
      compact.id,
      key,
      control.id,
      `reply:${next.id}`,
    ]);
    assertEquals(p.state.records.boundaries[compact.id], [compact.id]);
    assertEquals(p.state.messageIDs, [
      first.id,
      firstReply.id,
      compact.id,
      next.id,
      control.id,
      nextReply.id,
      lastReply.id,
    ]);
    assertEquals(p.entry(next.id)?.key, intent.key);
    assertEquals(p.entry(next.id)?.send?.phase, "committed");
    assertEquals(p.state.messagesByID[next.id].sourceOrder, next.sourceOrder);
    assertEquals(p.entry(nextReply.id)?.messageIDs, [
      nextReply.id,
      lastReply.id,
    ]);
    if (admission !== "reset") {
      assertStrictEquals(p.entry(firstReply.id), earlier);
    }

    const order = p.state.replyIDs;
    p.apply({ op: "agent.colors", colors: { build: "#123456" } });
    p.apply({
      op: "part.upsert",
      messageID: next.id,
      part: { ...next.parts[0], id: "native:text" },
    });
    assertStrictEquals(p.state.replyIDs, order);
    assertEquals(p.state.messagesByID[next.id].sourceOrder, next.sourceOrder);
  });
}

Deno.test("cooling retains unresolved input but retires committed send bodies with their source", () => {
  const p = createTranscriptProjection();
  p.send({ intent, message: message(), phase: "pending" });
  p.retain(new Set());
  assertEquals(p.state.replyIDs, [intent.key]);
  p.apply({ op: "message.upsert", message: message() });
  p.retain(new Set());
  assertEquals(p.state.replyIDs, []);
  p.reset([message()]);
  assertEquals(p.state.replyIDs, ["msg_send"]);
  assertEquals(p.entry("msg_send")?.send, undefined);
});
