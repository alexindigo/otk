// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Block } from "@otk/protocol";
import { blockquoteCopyText } from "@otk/client";

function paragraph(text: string): Block {
  return { b: "paragraph", inline: [{ i: "text", text }] };
}

Deno.test("blockquoteCopyText trims only outer whitespace and preserves paragraphs", () => {
  const blocks: readonly Block[] = [
    paragraph("\n  First  line"),
    paragraph("Second\nline  \n"),
  ];
  assertEquals(blockquoteCopyText(blocks), "First  line\n\nSecond\nline");
});

Deno.test("blockquoteCopyText copies inline code, link labels and hard breaks as prose", () => {
  assertEquals(
    blockquoteCopyText([{
      b: "paragraph",
      inline: [
        { i: "text", text: "Use " },
        { i: "code", text: "a < b" },
        { i: "break" },
        {
          i: "link",
          href: "https://example.com",
          inline: [{ i: "text", text: "the guide" }],
        },
      ],
    }]),
    "Use a < b\nthe guide",
  );
});

Deno.test("blockquoteCopyText preserves list item and nested quote boundaries", () => {
  assertEquals(
    blockquoteCopyText([
      paragraph("Intro"),
      {
        b: "list",
        ordered: true,
        start: 1,
        items: [
          { blocks: [paragraph("First"), paragraph("Detail")] },
          { blocks: [paragraph("Second")] },
        ],
      },
      { b: "quote", blocks: [paragraph("Nested"), paragraph("Still nested")] },
    ]),
    "Intro\n\nFirst\n\nDetail\nSecond\n\nNested\n\nStill nested",
  );
});

Deno.test("blockquoteCopyText handles tables and fenced code without Markdown wrappers", () => {
  assertEquals(
    blockquoteCopyText([
      {
        b: "table",
        align: [],
        header: [[{ i: "text", text: "Name" }], [{ i: "text", text: "Value" }]],
        rows: [[[{ i: "text", text: "one" }], [{ i: "text", text: "two" }]]],
      },
      { b: "code", text: "const x = 1;", lang: "ts" },
    ]),
    "Name\tValue\none\ttwo\n\nconst x = 1;",
  );
});

Deno.test("blockquoteCopyText returns empty text for absent or blank content", () => {
  assertEquals(blockquoteCopyText([]), "");
  assertEquals(blockquoteCopyText([paragraph(" \n\t "), { b: "rule" }]), "");
  assertEquals(blockquoteCopyText([{ b: "quote", blocks: [] }]), "");
});
