// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  isRealPrompt,
  type PeerPromptOrigin,
  type PluginPromptOrigin,
  samePromptOrigin,
  type UserMessage,
} from "../mod.ts";

const origin: PluginPromptOrigin = {
  kind: "plugin",
  source: "builtin",
  pluginId: "session-babysitter",
  label: "Session Babysitter",
};

Deno.test("peer attribution is a real prompt and compares every durable field", () => {
  const peer: PeerPromptOrigin = {
    kind: "peer",
    senderSessionID: "test-sender",
    label: "From Sender",
    messageKind: "message",
    idempotencyKey: "once",
  };
  assertEquals(isRealPrompt({ role: "user", origin: peer }), true);
  assertEquals(samePromptOrigin(peer, { ...peer }), true);
  assertEquals(samePromptOrigin(peer, origin), false);
  for (
    const patch of [
      { senderSessionID: "other" },
      { label: "Other" },
      { messageKind: "handoff" as const },
      { idempotencyKey: "twice" },
    ]
  ) assertEquals(samePromptOrigin(peer, { ...peer, ...patch }), false);
});

Deno.test("prompt origins compare structurally across wire serialization", () => {
  assertEquals(samePromptOrigin(undefined, undefined), true);
  assertEquals(samePromptOrigin(origin, { ...origin }), true);
  for (
    const patch of [
      { source: "user" as const },
      { pluginId: "other" },
      { label: "Other" },
    ]
  ) {
    assertEquals(samePromptOrigin(origin, { ...origin, ...patch }), false);
  }
  const values: UserMessage["origin"][] = [
    undefined,
    "synthetic",
    "system",
    "skill",
    "shell",
    "compaction",
    "external",
    origin,
  ];
  for (const [i, a] of values.entries()) {
    for (const [j, b] of values.entries()) {
      assertEquals(samePromptOrigin(a, b), i === j);
      assertEquals(samePromptOrigin(b, a), i === j);
    }
  }
});

Deno.test("real prompt classification accepts attribution but rejects context origins", () => {
  assertEquals(isRealPrompt({ role: "user" }), true);
  assertEquals(isRealPrompt({ role: "user", origin }), true);
  for (
    const kind of [
      "synthetic",
      "system",
      "skill",
      "shell",
      "compaction",
      "external",
    ] as const
  ) {
    assertEquals(isRealPrompt({ role: "user", origin: kind }), false);
  }
  assertEquals(isRealPrompt({ role: "assistant" }), false);
  assertEquals(isRealPrompt({ role: "context" }), false);
});
