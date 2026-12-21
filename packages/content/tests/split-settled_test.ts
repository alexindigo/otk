// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  type AssistantMessage,
  type ContentOp,
  reduceMessage,
} from "@otk/protocol";
import {
  markdown,
  splitSettled,
  StreamBuffers,
  StreamingMarkdown,
} from "../mod.ts";

Deno.test("splitSettled keeps a table or setext candidate out of semantic prose", () => {
  const head = "# Fixed\r\n\r\n";
  for (
    const [candidate, suffix] of [
      ["| A | B |\r\n", "| --- | --- |\r\n| 1 | 2 |\r\n\r\n"],
      ["Title\r\n", "===\r\n\r\n"],
    ]
  ) {
    assertEquals(splitSettled(head + candidate, true), {
      settled: markdown(head),
      pending: candidate,
    });
    assertEquals(splitSettled(head + candidate + suffix, true), {
      settled: markdown(head + candidate + suffix),
      pending: "",
    });
    assertEquals(splitSettled(head + candidate, false), {
      settled: markdown(head + candidate),
      pending: "",
    });
  }
});

Deno.test("all prefixes keep settled objects and match the complete parser", () => {
  const sources = [
    "# Fixed\n\nopen\n# break\nA | B\n--- | ---\na | b\n\n## End\n",
    "# Fixed\r\nTitle\r\n===\r\n\r\nTail",
    "Prose\n***\n===\n\nTail",
    "Prose\n#\n\nNext\n```ts\nline\n```\n\nTail",
    "Prose\n```\ncode\n```\n\n    indented\n\n    continued\n\nTail",
    "```\nbody\n```\t\n\nstill code\n```\n",
    "# Fixed\n\n- one\n\n  - nested\n  - next\n\nTail",
    "# Fixed\n\n- [x] done\n- [ ] remaining\n\n# Next\n",
    "# Fixed\n\n[link](/destination)\n\nNext",
    "# Fixed\n\n> quoted\ncontinued lazily\n\n> new quote\n\nTail",
    "# Fixed\n\n<!-- raw\n\ncontinues -->\n\nTail",
    "# Fixed\n\n[late\nlabel]\n\n[late label]: /final\n",
    "# Fixed\n\n[id]: /first\n\n[id]: /duplicate\n\n# [id]\n",
    "# Fixed\n\n[late](/incomplete\n\n[late]: /fallback\n",
    "# Fixed\n\nA raw <a href='/link'> opener\n\nhttps://example.test\n",
    "First\n\n    indented code\n\n    continuation\n\nSecond\n",
  ];
  for (const source of sources) {
    const stream = new StreamingMarkdown();
    let before: readonly import("@otk/protocol").Block[] = [];
    for (const character of source) {
      stream.append(character);
      const now = stream.splitSettled(true);
      const exact = markdown(stream.text);
      assertEquals(stream.snapshot().blocks, exact, stream.text);
      assertEquals(
        now.settled,
        exact.slice(0, now.settled.length),
        stream.text,
      );
      assertEquals(now, splitSettled(stream.text, true), stream.text);
      assertEquals(now.settled.slice(0, before.length), before, stream.text);
      for (const [i, block] of before.entries()) {
        assertStrictEquals(now.settled[i], block, stream.text);
      }
      before = now.settled;
    }
    assertEquals(stream.splitSettled(false), {
      settled: markdown(source),
      pending: "",
    });
  }
});

Deno.test("a terminal edge clears the published Markdown tail without receiving new source", () => {
  const buffers = new StreamBuffers();
  const events: ContentOp[] = [];
  const publish = (_id: string, event: ContentOp) => events.push(event);
  const message: AssistantMessage = {
    role: "assistant",
    id: "reply",
    sessionID: "session",
    agent: "assistant",
    model: { provider: "test", model: "test" },
    time: { created: 1 },
    parts: [],
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
  };
  const source = "# Fixed\n\nTitle\n";
  try {
    buffers.subscriptions("session", 1);
    buffers.upsert("session", "reply", {
      kind: "text",
      id: "part",
      synthetic: false,
      blocks: [],
    }, source);
    buffers.checkpoint("session", publish);
    const opened = reduceMessage(message, events[0])!;
    const initial = opened.parts[0];
    if (initial.kind !== "text") throw new Error("missing text part");
    assertEquals(initial.pending, { from: 1, text: "Title\n" });
    assertEquals(initial.blocks, markdown(source));
    assertEquals(buffers.overlay(message, true).parts, opened.parts);
    buffers.flushSession("session", publish);
    buffers.flushSession("session", publish);
    assertEquals(events.length, 2);
    assertEquals(events[1].op, "part.blocks");
    const ended = reduceMessage(opened, events[1])!.parts[0];
    if (ended.kind !== "text") throw new Error("missing text part");
    assertEquals(ended.pending, undefined);
    assertEquals(ended.blocks, markdown(source));
    assertStrictEquals(ended.blocks[0], initial.blocks[0]);
    assertEquals(buffers.source("part", "session", "reply"), source);
  } finally {
    buffers.stop();
  }
});
