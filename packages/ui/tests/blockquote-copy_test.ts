// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  copyBlockquote,
  showBlockquoteCopy,
} from "../components/blockquote-copy.ts";

Deno.test("quote copy is offered only for nonempty outer quotes outside prompts", () => {
  assertEquals(showBlockquoteCopy("Quote", false, false), true);
  assertEquals(showBlockquoteCopy("", false, false), false);
  assertEquals(showBlockquoteCopy("Nested", true, false), false);
  assertEquals(showBlockquoteCopy("Prompt", false, true), false);
});

Deno.test("quote copy writes source text and confirms only after clipboard acceptance", async () => {
  const accepted = Promise.withResolvers<void>();
  const events: string[] = [];
  const entries = [
    [globalThis, "isSecureContext", true],
    [globalThis, "document", { hasFocus: () => true }],
    [navigator, "clipboard", {
      writeText(text: string) {
        events.push(text);
        return accepted.promise;
      },
    }],
  ] as const;
  const originals = entries.map(([owner, key]) =>
    Object.getOwnPropertyDescriptor(owner, key)
  );
  try {
    for (const [owner, key, value] of entries) {
      Object.defineProperty(owner, key, { configurable: true, value });
    }
    const pending = copyBlockquote(
      "Quoted\n\npassage",
      () => events.push("Copied"),
    );
    assertEquals(events, ["Quoted\n\npassage"]);
    accepted.resolve();
    await pending;
    assertEquals(events, ["Quoted\n\npassage", "Copied"]);
  } finally {
    entries.forEach(([owner, key], index) => {
      const original = originals[index];
      if (original) Object.defineProperty(owner, key, original);
      else Reflect.deleteProperty(owner, key);
    });
  }
});

Deno.test("quote rendering uses the shared accessible action and nested quote boundary", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/Blocks.tsx", import.meta.url),
  );
  assertStringIncludes(source, '<blockquote class="otk-prose-quote">');
  assertStringIncludes(source, '<div class="otk-prose-quote-body">');
  assertStringIncludes(source, "<InQuote value>");
  assertStringIncludes(source, "<Show when={copyable()}>");
  assertStringIncludes(source, 'name: "blockquote.copy"');
  assertStringIncludes(source, 'title: "Copy quote"');
  assertStringIncludes(source, 'label="Copy quote"');
  assertStringIncludes(source, 'tooltip="Copy quote"');
  assertStringIncludes(
    source,
    '<span class="otk-prose-quote-confirmation" role="status">',
  );
  assertStringIncludes(source, "<CheckIcon />");
});
