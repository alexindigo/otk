// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  lastProviderUserContent,
  nativeAssistantReplies,
} from "../browser/support/keymap-observation.ts";

Deno.test("provider request capture uses only the last user content", () => {
  const content = "Use the selected agent\n";
  assertEquals(
    lastProviderUserContent({
      messages: [
        { role: "user", content: "You are in Plan mode." },
        { role: "user", content },
        { role: "assistant", content: "Later non-user history." },
      ],
    }),
    content,
  );
  assertEquals(lastProviderUserContent({ messages: [] }), undefined);
  assertEquals(lastProviderUserContent({}), undefined);
});

Deno.test("native reply capture preserves text, order, and duplicates", () => {
  const selected = "Selected reply.";
  const built = "Build reply.";
  const plan = {
    info: { role: "assistant", agent: "plan" },
    parts: [{ type: "text", text: selected }],
  };
  assertEquals(
    nativeAssistantReplies([
      { ...plan, info: { role: "user" } },
      {
        ...plan,
        parts: [{ type: "tool", text: built }, ...plan.parts],
      },
      {
        info: { role: "assistant", agent: "build" },
        parts: [{ type: "text", text: built }],
      },
      plan,
    ]),
    [
      { text: selected, agent: "plan" },
      { text: built, agent: "build" },
      { text: selected, agent: "plan" },
    ],
  );
});
