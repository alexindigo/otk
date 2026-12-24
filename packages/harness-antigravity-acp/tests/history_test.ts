// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact } from "@otk/contract";
import { assignHistoryOrder, mergeLiveTurnHistory } from "../history.ts";

Deno.test("ACP assigns history order without mutating decoder facts", () => {
  const messages: MessageFact[] = [
    { id: "acp:8:user", role: "user", time: { created: 0 }, parts: [] },
    {
      id: "acp:10:user",
      role: "user",
      time: { created: 0 },
      sourceOrder: 42,
      parts: [],
    },
  ];
  assertEquals(assignHistoryOrder(messages), [
    { ...messages[0], sourceOrder: 0 },
    { ...messages[1], sourceOrder: 1 },
  ]);
  assertEquals(messages.map(({ sourceOrder }) => sourceOrder), [undefined, 42]);
});

Deno.test("ACP live history merge preserves replay order and skips duplicate live IDs", function testHistoryMerge() {
  const replayed: MessageFact = {
    id: "persisted",
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const unique = { ...replayed, id: "current" };
  const overlap = { ...replayed, time: { created: 2 } };
  assertEquals(mergeLiveTurnHistory([replayed], [overlap, unique]), [
    replayed,
    unique,
  ]);
});

Deno.test("ACP coalesces only a matching trailing synthetic user and preserves live attachments", () => {
  const replayed: MessageFact = {
    id: "acp:user:native-key",
    role: "user",
    time: { created: 0 },
    parts: [{ kind: "text", id: "replay-text", text: "do hotfix" }],
  };
  const live: MessageFact = {
    ...replayed,
    id: "caller-owned",
    time: { created: 2000 },
    parts: [
      { kind: "text", id: "first", text: "do " },
      { kind: "file", id: "attachment", name: "Image", mime: "image/png" },
      { kind: "text", id: "last", text: "hotfix" },
    ],
  };
  assertEquals(mergeLiveTurnHistory([replayed], [live]), [live]);

  const unrelated = { ...replayed, id: "other-caller" };
  const empty = { ...replayed, parts: [] };
  const different = {
    ...replayed,
    parts: [{ kind: "text" as const, id: "different", text: "stop" }],
  };
  const withReplayAttachment = {
    ...replayed,
    parts: [...replayed.parts, { kind: "file" as const, id: "replay-file" }],
  };
  for (const keep of [unrelated, empty, different, withReplayAttachment]) {
    assertEquals(mergeLiveTurnHistory([keep], [live]), [keep, live]);
  }
  assertEquals(mergeLiveTurnHistory([replayed, unrelated], [live]), [
    replayed,
    unrelated,
    live,
  ]);
});
