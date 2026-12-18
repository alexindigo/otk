// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type Draft, emptyDraft } from "@otk/client";
import { serverPath } from "../components/prompt/attachments.ts";
import { registerPastePrompt } from "../features/prompt/paste.ts";
import { PromptRegistry } from "../registries/prompt.ts";

Deno.test("serverPath rejects plain prose and accepts path-shaped values", () => {
  for (
    const prose of [
      "",
      "   ",
      "hello",
      "!literal",
      "krtek marketing App marketing strategy",
      "Use A / B to fix it.",
      "Check foo.bar. Next sentence.",
      "https://example.com/file.ts",
      "line one\nline two",
      "a".repeat(600) + ".ts",
    ]
  ) {
    assertEquals(serverPath(prose), undefined, `expected reject: ${prose}`);
  }
  for (
    const [input, expected] of [
      ["README.md", "README.md"],
      ['"README.md"', "README.md"],
      ["src/app.ts", "src/app.ts"],
      ["./foo/bar.rs", "./foo/bar.rs"],
      ["/home/user/file.txt", "/home/user/file.txt"],
      ["foo bar/baz.txt", "foo bar/baz.txt"],
      [".gitignore", ".gitignore"],
      ["file:///home/user/file.txt", "file:///home/user/file.txt"],
    ]
  ) {
    assertEquals(serverPath(input), expected, `expected accept: ${input}`);
  }
});

Deno.test("paste path enrichment is best-effort and never calls fail on find.files rejection", async () => {
  const registry = new PromptRegistry();
  registerPastePrompt(registry);
  let draft = emptyDraft();
  const failures: unknown[] = [];
  const ctx = {
    acceptFiles: () => {},
    selection: () => ({ start: 0, end: 0 }),
    prefs: () => ({ pasteSummary: "off" }),
    change: (update: (current: Draft) => Draft) => {
      draft = update(draft);
      return draft;
    },
    supports: (capability: string) => capability === "files",
    rpc: () =>
      Promise.reject(
        new Error("The native catalog did not settle while reading files."),
      ),
    sessionID: () => "ses_1",
    active: () => true,
    settleDraft: (update: (current: Draft) => Draft) => {
      draft = update(draft);
      return draft;
    },
    fail: (error: unknown) => {
      failures.push(error);
    },
  } as unknown as Parameters<PromptRegistry["create"]>[0];
  const features = registry.create(ctx);
  const event = {
    clipboardData: {
      files: [],
      getData: () => "src/app.ts",
    },
    preventDefault() {},
  } as unknown as ClipboardEvent;
  await features[0].paste?.(event);
  assertEquals(draft.input, "src/app.ts");
  assertEquals(failures, []);
});
