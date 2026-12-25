// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { chosen, promptContent, promptText } from "../prompt.ts";

Deno.test("text, images and documents become Claude Code's own blocks", () => {
  const content = promptContent([
    { kind: "text", text: "look" },
    { kind: "file", mime: "image/png", dataBase64: "AA==" },
    {
      kind: "file",
      mime: "application/pdf",
      name: "a.pdf",
      dataBase64: "AA==",
    },
    { kind: "file", mime: "text/x-log", name: "a.log", dataBase64: btoa("hi") },
  ]);
  assertEquals(content.map((block) => block.type), [
    "text",
    "image",
    "document",
    "document",
  ]);
  assertEquals(promptText(content), "look");
});

Deno.test("paths and agents are named, once", () => {
  const mention = { start: 0, end: 5, text: "@a.ts" };
  assertEquals(
    promptContent([
      { kind: "file", source: "path", path: "a b.ts" },
      { kind: "file", source: "path", path: "a.ts", mention },
      {
        kind: "file",
        source: "path",
        path: "a.ts",
        range: { start: 2, end: 4 },
      },
      { kind: "agent", name: "reviewer" },
      { kind: "agent", name: "reviewer", mention },
    ]).map((block) => block.type === "text" && block.text),
    ['@"a b.ts"', "@a.ts#L2-4", "@agent-reviewer"],
  );
});

Deno.test("what Claude Code cannot take is refused before the prompt is sent", () => {
  for (
    const part of [
      { kind: "file", mime: "video/mp4", dataBase64: "/w==" },
      { kind: "file", source: "resource", uri: "x:y" },
      { kind: "new-kind" },
    ]
  ) assertThrows(() => promptContent([part]));
});

Deno.test("only what was chosen is set", () => {
  assertEquals(chosen(undefined), { model: undefined, effort: undefined });
  assertEquals(chosen({ model: { model: "opus" }, variant: "low" }), {
    model: "opus",
    effort: "low",
  });
});
