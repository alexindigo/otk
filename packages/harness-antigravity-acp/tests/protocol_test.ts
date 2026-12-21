// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  closeOpenTool,
  snippetDiff,
  toolName,
  toolUpdate,
} from "../protocol.ts";

Deno.test("Antigravity tool names prefer native Run titles and retain previous names", () => {
  for (
    const [title, name] of [
      ["Run run_command?", "run_command"],
      ["Running view_file", "view_file"],
      ["Run mcp_srv_tool", "mcp_srv_tool"],
      ["run_command", "run_command"],
      ["Read fixture", "Read fixture"],
    ]
  ) assertEquals(toolName({ title }), name, title);
  const previous = toolUpdate({ toolCallId: "tool", title: "Run view_file?" });
  assertEquals(
    toolName({ name: "reported", title: "Read fixture" }, previous),
    "reported",
  );
  assertEquals(toolName({ title: "Read fixture" }, previous), "view_file");
});

Deno.test("Antigravity run_command uses native command, cwd, result and exit code", () => {
  const start = toolUpdate({
    toolCallId: "command",
    title: "Run run_command?",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "pwd", Cwd: "/workspace" },
  });
  assertEquals(start?.kind, "bash");
  assertEquals(start?.sourceName, "run_command");
  assertEquals(start?.output, "");
  const completed = toolUpdate({
    toolCallId: "command",
    status: "completed",
    rawOutput: { combinedOutput: "/workspace\n", exitCode: 0 },
  }, start);
  assertEquals(completed?.kind, "bash");
  assertEquals(completed?.command, "pwd");
  assertEquals(completed?.cwd, "/workspace");
  assertEquals(completed?.output, "/workspace\n");
  assertEquals(completed?.exitCode, 0);
  assertEquals(completed?.status, "completed");
});

Deno.test("Antigravity skips blank aliases, maps nonzero command exits and bounds output", () => {
  const failed = toolUpdate({
    toolCallId: "command",
    status: "completed",
    rawInput: {
      CommandLine: " ",
      commandLine: "  false ",
      Cwd: "",
      cwd: " /workspace ",
    },
    rawOutput: { exitCode: 2, combinedOutput: "é".repeat(40 * 1024) },
  });
  assertEquals(failed?.command, "false");
  assertEquals(failed?.cwd, "/workspace");
  assertEquals(failed?.exitCode, 2);
  assertEquals(failed?.status, "error");
  assertEquals(failed?.failure, { message: "Exited with code 2" });
  assertEquals(failed?.output, "é".repeat(32 * 1024));
  assertEquals(failed?.outputTruncated, true);
  const fractional = toolUpdate({
    toolCallId: "fractional",
    status: "completed",
    rawOutput: { command_line: "true", workingDir: "/work", exitCode: 2.5 },
  });
  assertEquals(fractional?.cwd, "/work");
  assertEquals(fractional?.exitCode, undefined);
  assertEquals(fractional?.status, "completed");
  assertEquals(fractional?.output, "");
});

Deno.test("Antigravity tool kind upgrades once and survives sparse updates", () => {
  const unknown = toolUpdate({ toolCallId: "late", title: "Run run_command?" });
  const promoted = toolUpdate({
    toolCallId: "late",
    rawInput: { command: "cat file" },
    content: [
      { type: "content", content: { type: "text", text: "first" } },
      { type: "content", content: { type: "text", text: "second" } },
    ],
  }, unknown);
  const result = toolUpdate({
    toolCallId: "late",
    status: "completed",
    rawOutput: { irrelevant: "no JSON fallback" },
  }, promoted);
  assertEquals([unknown?.kind, promoted?.kind, result?.kind], [
    "external",
    "bash",
    "bash",
  ]);
  assertEquals([result?.command, result?.output], [
    "cat file",
    "first\nsecond",
  ]);
});

Deno.test("Antigravity edits expose one typed snippet hunk per diff and path-only edits", () => {
  const edit = toolUpdate({
    toolCallId: "edit",
    locations: [{ path: "/wrong" }],
    rawInput: { TargetFile: "/also-wrong" },
    content: [
      { type: "diff", path: "/file", oldText: "old\n", newText: "new\nline\n" },
      { type: "diff", path: "/added", oldText: null, newText: "created" },
    ],
  });
  assertEquals([edit?.kind, edit?.path, edit?.diagnostics], [
    "edit",
    "/file",
    [],
  ]);
  assertEquals(edit?.files, [{
    path: "/file",
    status: "modified",
    additions: 2,
    deletions: 1,
    hunks: [{
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      lines: [
        { kind: "del", text: "old" },
        { kind: "add", text: "new" },
        { kind: "add", text: "line" },
      ],
    }],
  }, {
    path: "/added",
    status: "added",
    additions: 1,
    deletions: 0,
    hunks: [{
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: [{ kind: "add", text: "created" }],
    }],
  }]);
  assertEquals(snippetDiff("/deleted", "deleted", null).status, "deleted");
  const pathOnly = toolUpdate({
    toolCallId: "edit",
    kind: "edit",
    rawInput: { TargetFile: "/path" },
  });
  assertEquals([pathOnly?.kind, pathOnly?.path, pathOnly?.files], [
    "edit",
    "/path",
    [],
  ]);
  assertEquals(toolUpdate({ toolCallId: "edit" }, edit)?.files, edit?.files);
});

Deno.test("Antigravity ignores arbitrary JSON shapes in tool fields", () => {
  assertEquals(toolUpdate(null), undefined);
  assertEquals(toolUpdate(["not a tool"]), undefined);
  for (
    const raw of [
      null,
      false,
      "text",
      4,
      [{ CommandLine: "ignore" }],
      { CommandLine: {}, combinedOutput: [], exitCode: "2" },
      [{ type: "content", content: { type: "text", text: { invalid: true } } }],
    ]
  ) {
    assertEquals(
      toolUpdate({
        toolCallId: "tool",
        rawInput: raw,
        rawOutput: raw,
        content: raw,
      })?.kind,
      "external",
    );
  }
  const malformedDiff = toolUpdate({
    toolCallId: "tool",
    content: [{ type: "diff", path: "/x", oldText: [], newText: 7 }],
  });
  assertEquals(malformedDiff?.kind, "edit");
  assertEquals(malformedDiff?.path, "/x");
  assertEquals(malformedDiff?.files, []);
});

Deno.test("Antigravity settles open tools and leaves terminal tools intact", () => {
  for (const status of ["pending", "running"] as const) {
    const call = toolUpdate({ toolCallId: "tool" });
    assert(call);
    const open = { ...call, status };
    assertEquals(closeOpenTool(open, "completed"), {
      ...open,
      status: "completed",
    });
    assertEquals(closeOpenTool(open, "error", "Failed"), {
      ...open,
      status: "error",
      error: "Failed",
      failure: { message: "Failed" },
    });
    assertEquals(closeOpenTool(open, "error").error, "Turn did not complete");
    for (const terminal of ["completed", "error", "denied"] as const) {
      const done = { ...call, status: terminal };
      assert(closeOpenTool(done, "error") === done);
    }
  }
});
