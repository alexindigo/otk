// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createCssVariablesTheme, createHighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import { bundledLanguages } from "shiki/langs";
import { highlightBlock } from "../highlight/client.ts";
import { CodeProjection } from "../highlight/lines.ts";
import { tokenizeLinesWithLengthGuard } from "../highlight/overlong.ts";
import {
  HIGHLIGHT_MAX_LINE_CHARS,
  isOverlongHighlightLine,
} from "../highlight/policy.ts";
import type { HighlightChunk, HighlightToken } from "../highlight/types.ts";

const blob = `{"payload":"${"x".repeat(17_000)}"}`;

function assertPlainLine(tokens: HighlightToken[], text: string) {
  const found = tokens.filter((token) => token.content === text);
  assertEquals(found.length, 1, "Overlong line must be one plain token");
  assertEquals(found[0].color, undefined);
  assertEquals(found[0].fontStyle, undefined);
}

function assertSource(source: string, tokens: HighlightToken[]) {
  assertEquals(tokens.map((token) => token.content).join(""), source);
  new CodeProjection(source, "ts").verifySource(0, tokens);
}

Deno.test("overlong highlight policy includes the 8192-character boundary", () => {
  assertEquals(HIGHLIGHT_MAX_LINE_CHARS, 8192);
  assertEquals(isOverlongHighlightLine(0), false);
  assertEquals(isOverlongHighlightLine(8192), false);
  assertEquals(isOverlongHighlightLine(8193), true);
});

Deno.test("length guard sends only contiguous normal segments to the tokenizer and restores exact endings", () => {
  for (
    const endings of [
      ["\n", "\n", "\n", "\n"],
      ["\r\n", "\r\n", "\r\n", "\r\n"],
      ["\r", "\r", "\r", "\r"],
      ["\r\n", "\n", "\r", "\r\n"],
    ]
  ) {
    const lines = [
      'const first = "\u00e9 \ud83d\ude00";',
      "/* open",
      blob,
      "continued */",
      "const last = 2;",
    ];
    const source = lines.map((line, index) => line + (endings[index] ?? ""))
      .join("");
    const calls: string[] = [];
    let state = 0;
    const result = tokenizeLinesWithLengthGuard(
      source,
      source.includes("\r"),
      (text) => {
        calls.push(text);
        assert(!text.includes(blob));
        // The same closure owns state before and after a skipped line.
        return text.split("\n").map((content) => [{
          content,
          color: `normal-${++state}`,
        }]);
      },
    );
    assertEquals(calls, [
      lines.slice(0, 2).join("\n"),
      lines.slice(3).join("\n"),
    ]);
    assertEquals(
      result.filter((token) => token.color).map((token) => token.color),
      ["normal-1", "normal-2", "normal-3", "normal-4"],
    );
    assertPlainLine(result, blob);
    assertSource(source, result);
  }
});

Deno.test("length guard covers exact-boundary lines, blank rows, consecutive long lines and unfinished tails", () => {
  const normal = "a".repeat(8192);
  const long = "b".repeat(8193);
  for (
    const source of [
      "",
      "\r\n",
      `${normal}\r\n${long}\r${blob}\n\nnormal\n${blob}`,
      blob,
      blob + "\r\n",
    ]
  ) {
    const calls: string[] = [];
    const result = tokenizeLinesWithLengthGuard(
      source,
      source.includes("\r"),
      (text) => {
        calls.push(text);
        return text.split("\n").map((content) => {
          assert(!isOverlongHighlightLine(content.length));
          return [{ content, color: "normal" }];
        });
      },
    );
    assertSource(source, result);
    if (source.includes(normal)) {
      assert(calls.some((text) => text.includes(normal)));
    }
    if (source === blob || source === blob + "\r\n") {
      assertEquals(calls, []);
      assertPlainLine(result, blob);
    }
  }
});

Deno.test("worker guards prepared, completed and unfinished overlong lines with exact append recall", async () => {
  for (const ending of ["\n", "\r\n", "\r"]) {
    for (const prepared of [false, true]) {
      const source =
        `const before = 1;${ending}${blob}${ending}const after = 2;`;
      const block = highlightBlock();
      const tokens: HighlightToken[] = [];
      const consume = (chunk: HighlightChunk) =>
        tokens.splice(chunk.from, tokens.length - chunk.from, ...chunk.tokens);
      let generation = 0;
      try {
        if (prepared) await block.prepare("ts", source);
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: source,
          streaming: true,
        }, consume);
        assertSource(source, tokens);
        assertPlainLine(tokens, blob);
        assert(
          tokens.some((token) => token.content === "const" && token.color),
        );

        const shortTail = source + ending + '"tail';
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: shortTail,
          streaming: true,
        }, consume);
        assertSource(shortTail, tokens);
        const longTail = '"tail' + "y".repeat(9_000);
        const growing = source + ending + longTail;
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: growing,
          streaming: true,
        }, consume);
        assertSource(growing, tokens);
        assertPlainLine(tokens, longTail);
        const continued = growing + "z";
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: continued,
          streaming: true,
        }, consume);
        assertSource(continued, tokens);
        assertPlainLine(tokens, longTail + "z");

        // A terminal CR gains its LF on the next capture, not another row.
        const completed = continued + "\r";
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: completed,
          streaming: true,
        }, consume);
        assertSource(completed, tokens);
        const final = completed + "\nconst final = 3;";
        await block.capture({
          generation: ++generation,
          lang: "ts",
          text: final,
          streaming: false,
        }, consume);
        assertSource(final, tokens);
        assertPlainLine(tokens, longTail + "z");
        assert(
          tokens.some((token) => token.content === "final" && token.color),
        );
      } finally {
        block.dispose();
      }
    }
  }
});

Deno.test("worker never styles a wholly unfinished overlong source during preparation or close", async () => {
  for (const prepared of [false, true]) {
    const block = highlightBlock();
    const tokens: HighlightToken[] = [];
    const consume = (chunk: HighlightChunk) =>
      tokens.splice(chunk.from, tokens.length - chunk.from, ...chunk.tokens);
    try {
      if (prepared) await block.prepare("json", blob);
      for (const generation of [1, 2]) {
        const source = blob + (generation === 2 ? " " : "");
        await block.capture({
          generation,
          lang: "json",
          text: source,
          streaming: generation === 1,
        }, consume);
        assertSource(source, tokens);
        assertPlainLine(tokens, source);
      }
    } finally {
      block.dispose();
    }
  }
});

Deno.test("viewport and dense captures skip overlong lines without advancing multiline grammar state", async () => {
  const core = await createHighlighterCore({
    langs: [await bundledLanguages.ts()],
    themes: [
      createCssVariablesTheme({
        name: "otk-dark",
        variablePrefix: "--otk-syntax-",
      }),
    ],
    engine: createOnigurumaEngine(import("shiki/wasm")),
  });
  try {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const long = "*/" + blob;
      const lines = Array.from(
        { length: 130 },
        (_, index) =>
          index === 0
            ? "/* open"
            : index === 40 || index === 100
            ? long
            : index === 105
            ? "*/"
            : `const value${index} = ${index};`,
      );
      // Independent oracle: skipped lines are absent from grammar input, not
      // replaced with blank lines which could themselves change grammar state.
      const rows = core.codeToTokens(
        lines.filter((line) => line !== long).join("\n"),
        { lang: "ts", theme: "otk-dark" },
      ).tokens;
      let row = 0;
      const expected = lines.map((line, index) =>
        [
          ...(line === long ? [{ content: long }] : rows[row++]),
          ...(index < lines.length - 1 ? [{ content: ending }] : []),
        ].map(({ content, color, fontStyle }: HighlightToken) => ({
          content,
          color,
          fontStyle,
        }))
      );
      const source = lines.join(ending);
      const start = lines.slice(0, 96).join(ending).length + ending.length;
      const end = lines.slice(0, 128).join(ending).length + ending.length;
      const block = highlightBlock();
      const full: HighlightToken[] = [];
      let projections = 0;
      try {
        await block.prepare("ts", source);
        block.focus([{ start, end }]);
        await block.capture({
          generation: 1,
          lang: "ts",
          text: source,
          streaming: false,
        }, (chunk) => {
          full.splice(chunk.from, full.length - chunk.from, ...chunk.tokens);
        }, (projection) => {
          assertEquals(projection.start, start);
          assertEquals(projection.tokens, expected.slice(96, 128).flat());
          new CodeProjection(source, "ts").verifySource(
            start,
            projection.tokens,
          );
          assertPlainLine(projection.tokens, long);
          projections++;
        });
        assertEquals(projections, 1);
        assertSource(source, full);
        assertEquals(full, expected.flat());
      } finally {
        block.dispose();
      }
    }
  } finally {
    core.dispose();
  }
});
