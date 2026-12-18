// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { CommandHub, type Draft, emptyDraft, serialize } from "@otk/client";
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

Deno.test("registerPastePrompt owns prompt.insert-terminal-selection using the exact paste mechanism and focus handoff", async () => {
  const registry = new PromptRegistry();
  registerPastePrompt(registry);
  const commands = new CommandHub();
  let draft = emptyDraft();
  let caret: number | undefined;
  const focused: string[] = [];
  const cleanups: (() => void)[] = [];
  const ctx = {
    commands,
    mount: (setup: () => void | (() => void)) => {
      const release = setup();
      if (release) cleanups.push(release);
    },
    acceptFiles: () => {},
    selection: () => ({ start: draft.input.length, end: draft.input.length }),
    prefs: () => ({ pasteSummary: true }),
    change: (
      update: (current: Draft) => Draft,
      at?: number | ((next: Draft) => number | undefined),
    ) => {
      draft = update(draft);
      caret = typeof at === "function" ? at(draft) : at;
      return draft;
    },
    supports: () => false,
    rpc: () => Promise.resolve([]),
    sessionID: () => "ses_1",
    active: () => true,
    settleDraft: (update: (current: Draft) => Draft) => {
      draft = update(draft);
      return draft;
    },
    focus: (event: string) => {
      focused.push(event);
    },
  } as unknown as Parameters<PromptRegistry["create"]>[0];
  registry.create(ctx);
  try {
    assertEquals(
      commands.enabled("prompt.insert-terminal-selection", undefined, {
        text: "short line",
      }),
      true,
    );
    await commands.run("prompt.insert-terminal-selection", {
      text: "short line\r\nsecond",
    });
    assertEquals(draft.input, "short line\nsecond");
    assertEquals(draft.chips, []);
    assertEquals(caret, "short line\nsecond".length);
    assertEquals(focused, ["terminal-add"]);

    draft = emptyDraft();
    await commands.run("prompt.insert-terminal-selection", {
      text: "line 1\r\nline 2\r\nline 3",
    });
    assertEquals(draft.chips.length, 1);
    assertEquals(draft.chips[0].label, "Pasted 3 lines");
    assertEquals(caret, draft.chips[0].end! + 1);
    assertEquals(serialize(draft), [{
      kind: "text",
      text: "line 1\nline 2\nline 3 ",
    }]);
    assertEquals(focused, ["terminal-add", "terminal-add"]);
  } finally {
    for (const release of cleanups) release();
  }
});
