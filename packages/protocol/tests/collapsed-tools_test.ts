// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type {
  BashCall,
  EditCall,
  ExternalCall,
  Message,
  PatchCall,
  QuestionCall,
  ReadCall,
  SkillCall,
  TodoCall,
  WriteCall,
} from "../content.ts";
import {
  COLLAPSED_TOOL_THRESHOLD_BYTES,
  collapseMessagesTools,
  collapseMessageTools,
  collapseToolCall,
  isToolCollapsedEligible,
} from "../collapsed-tools.ts";

const time = { start: 1000, end: 2000 };

Deno.test("collapseToolCall strips bulky completed bash output while preserving header fields", () => {
  const call: BashCall = {
    tool: "bash",
    callID: "c1",
    status: "completed",
    title: "Run tests",
    command: "deno test",
    description: "Run test suite",
    cwd: "/work",
    exitCode: 0,
    outputBytes: 4096,
    outputTruncated: false,
    output: "x".repeat(4096),
    time,
  };
  const collapsed = collapseToolCall(call);
  assertEquals(collapsed.collapsed, true);
  assert(
    (collapsed.detailBytes ?? 0) >= 4096,
    `expected detailBytes >= 4096, got ${collapsed.detailBytes}`,
  );
  assertEquals(collapsed.tool, "bash");
  if (collapsed.tool === "bash") {
    assertEquals(collapsed.command, "deno test");
    assertEquals(collapsed.description, "Run test suite");
    assertEquals(collapsed.cwd, "/work");
    assertEquals(collapsed.exitCode, 0);
    assertEquals(collapsed.outputBytes, 4096);
    assertEquals(collapsed.output, "");
  }
  // Idempotent when called on an already-collapsed call.
  assertStrictEquals(collapseToolCall(collapsed), collapsed);
});

Deno.test("collapseToolCall preserves small tool outputs below threshold", () => {
  const small: BashCall = {
    tool: "bash",
    callID: "c-small",
    status: "completed",
    command: "echo hi",
    output: "hi\n",
    time,
  };
  assertStrictEquals(collapseToolCall(small), small);
  assertEquals(small.collapsed, undefined);
});

Deno.test("collapseToolCall ships full bodies for running, pending, error, denied, failed, question, and todo tools", () => {
  const big = "x".repeat(4096);
  const running: BashCall = {
    tool: "bash",
    callID: "c-run",
    status: "running",
    command: "tail -f log",
    output: big,
    time: { start: 1000 },
  };
  const pending: BashCall = { ...running, callID: "c-pend", status: "pending" };
  const errored: BashCall = {
    ...running,
    callID: "c-err",
    status: "error",
    error: "boom",
  };
  const denied: BashCall = { ...running, callID: "c-den", status: "denied" };
  const nonzero: BashCall = {
    ...running,
    callID: "c-nz",
    status: "completed",
    exitCode: 1,
  };
  const interpretedFailure: ReadCall = {
    tool: "read",
    callID: "c-fail",
    status: "completed",
    path: "/a.ts",
    loaded: [],
    failure: { message: "File not found" },
    output: big,
    time,
  };
  const question: QuestionCall = {
    tool: "question",
    callID: "c-q",
    status: "completed",
    questions: [{
      text: big,
      options: [{ label: "Yes", description: big }],
      answer: ["Yes"],
    }],
    time,
  };
  const todo: TodoCall = {
    tool: "todo",
    callID: "c-todo",
    status: "completed",
    items: Array.from({ length: 20 }, (_, i) => ({
      id: `t${i}`,
      content: `Task ${i} ${"z".repeat(40)}`,
      status: "completed" as const,
    })),
    time,
  };
  for (
    const call of [
      running,
      pending,
      errored,
      denied,
      nonzero,
      interpretedFailure,
      question,
      todo,
    ]
  ) {
    assertEquals(isToolCollapsedEligible(call), false, call.callID);
    assertStrictEquals(collapseToolCall(call), call, call.callID);
  }
});

Deno.test("collapseToolCall strips edit/patch hunks & diagnostics while keeping file paths and +/- counts", () => {
  const edit: EditCall = {
    tool: "edit",
    callID: "c-edit",
    status: "completed",
    path: "/repo/a.ts",
    files: [{
      path: "/repo/a.ts",
      status: "modified",
      additions: 12,
      deletions: 4,
      hunks: [{
        oldStart: 1,
        oldLines: 10,
        newStart: 1,
        newLines: 18,
        lines: Array.from({ length: 20 }, (_, i) => ({
          kind: "add" as const,
          text: `const line${i} = "${"a".repeat(60)}";`,
          newNo: i + 1,
        })),
      }],
      diagnostics: [{
        severity: "warning",
        line: 3,
        col: 1,
        message: "unused",
      }],
    }],
    diagnostics: [{ severity: "warning", line: 3, col: 1, message: "unused" }],
    output: "edited",
    time,
  };
  const collapsed = collapseToolCall(edit);
  assertEquals(collapsed.collapsed, true);
  assert(collapsed.tool === "edit");
  assertEquals(collapsed.path, "/repo/a.ts");
  assertEquals(collapsed.files, [{
    path: "/repo/a.ts",
    status: "modified",
    additions: 12,
    deletions: 4,
    hunks: [],
  }]);
  assertEquals(collapsed.diagnostics, []);
  assertEquals(collapsed.output, undefined);

  const patch: PatchCall = {
    tool: "patch",
    callID: "c-patch",
    status: "completed",
    files: [{
      path: "/repo/b.ts",
      oldPath: "/repo/old.ts",
      status: "moved",
      additions: 5,
      deletions: 2,
      hunks: edit.files[0].hunks,
    }],
    time,
  };
  const collapsedPatch = collapseToolCall(patch);
  assertEquals(collapsedPatch.collapsed, true);
  assert(collapsedPatch.tool === "patch");
  assertEquals(collapsedPatch.files, [{
    path: "/repo/b.ts",
    oldPath: "/repo/old.ts",
    status: "moved",
    additions: 5,
    deletions: 2,
    hunks: [],
  }]);
});

Deno.test("collapseToolCall strips write content, read/skill outputContent, and large external input/metadata while keeping a summary", () => {
  const write: WriteCall = {
    tool: "write",
    callID: "c-write",
    status: "completed",
    path: "/repo/new.ts",
    lang: "typescript",
    content: "export const data = 1;\n".repeat(100),
    diagnostics: [],
    time,
  };
  const cw = collapseToolCall(write);
  assertEquals(cw.collapsed, true);
  assert(cw.tool === "write");
  assertEquals(cw.path, "/repo/new.ts");
  assertEquals(cw.lang, "typescript");
  assertEquals(cw.content, "");

  const read: ReadCall = {
    tool: "read",
    callID: "c-read",
    status: "completed",
    path: "/repo/big.ts",
    offset: 1,
    limit: 200,
    loaded: ["/repo/AGENTS.md"],
    output: "file text\n".repeat(200),
    outputContent: {
      kind: "file",
      text: "file text\n".repeat(200),
      lang: "typescript",
      startLine: 1,
      endLine: 200,
      truncated: false,
    },
    time,
  };
  const cr = collapseToolCall(read);
  assertEquals(cr.collapsed, true);
  assert(cr.tool === "read");
  assertEquals(cr.path, "/repo/big.ts");
  assertEquals(cr.offset, 1);
  assertEquals(cr.limit, 200);
  assertEquals(cr.loaded, []);
  assertEquals(cr.output, undefined);
  assertEquals(cr.outputContent, undefined);

  const skill: SkillCall = {
    tool: "skill",
    callID: "c-skill",
    status: "completed",
    name: "otk-vm",
    outputContent: {
      kind: "skill",
      text: "# Skill\n" + "instruction ".repeat(200),
      directory: "/skills/otk-vm",
      paths: ["/skills/otk-vm/SKILL.md"],
    },
    time,
  };
  const cs = collapseToolCall(skill);
  assertEquals(cs.collapsed, true);
  assert(cs.tool === "skill");
  assertEquals(cs.name, "otk-vm");
  assertEquals(cs.outputContent, undefined);

  const external: ExternalCall = {
    tool: "external",
    callID: "c-ext",
    status: "completed",
    name: "execute",
    summary: "",
    input: JSON.stringify({
      code: `await tools.github.list_issues({ repo: "otk" });\n// ${
        "p".repeat(1200)
      }`,
    }),
    metadata: JSON.stringify({ trace: "m".repeat(1200) }),
    output: "r".repeat(2000),
    time,
  };
  const ce = collapseToolCall(external);
  assertEquals(ce.collapsed, true);
  assert(ce.tool === "external");
  assertEquals(ce.name, "execute");
  assertEquals(ce.summary, "tools.github.list_issues");
  assertEquals(ce.input, undefined);
  assertEquals(ce.metadata, undefined);
  assertEquals(ce.output, undefined);
});

Deno.test("collapseToolCall preserves parent when any nested child is running or failed", () => {
  const call: BashCall = {
    tool: "bash",
    callID: "c-parent",
    status: "completed",
    command: "pipeline",
    output: "x".repeat(2048),
    children: [{
      tool: "bash",
      callID: "c-child",
      status: "running",
      command: "sub",
      output: "running...",
      time: { start: 1000 },
    }],
    time,
  };
  assertEquals(isToolCollapsedEligible(call), false);
  assertStrictEquals(collapseToolCall(call), call);
});

Deno.test("collapseMessagesTools invokes onCollapsed only for stripped parts and leaves unchanged messages intact", () => {
  const bigPart = {
    kind: "tool" as const,
    id: "p-big",
    call: {
      tool: "bash" as const,
      callID: "c-big",
      status: "completed" as const,
      command: "cat big.log",
      output: "line\n".repeat(1000),
      time,
    },
  };
  const untouched: Message = {
    id: "m-text",
    sessionID: "s1",
    role: "user",
    time: { created: 1 },
    parts: [{ kind: "text", id: "p-t", blocks: [], synthetic: false }],
  };
  const withTool: Message = {
    id: "m-tool",
    sessionID: "s1",
    role: "assistant",
    agent: "build",
    model: { provider: "p", model: "m" },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    time: { created: 2, completed: 3 },
    parts: [bigPart],
  };

  const recorded: [string, string][] = [];
  const beforeSize = JSON.stringify([untouched, withTool]).length;
  const collapsed = collapseMessagesTools([untouched, withTool], {
    thresholdBytes: COLLAPSED_TOOL_THRESHOLD_BYTES,
    onCollapsed: (messageID, part) => recorded.push([messageID, part.id]),
  });
  const afterSize = JSON.stringify(collapsed).length;

  assertStrictEquals(collapsed[0], untouched);
  assertEquals(recorded, [["m-tool", "p-big"]]);
  assert(collapsed[1].parts[0].kind === "tool");
  assertEquals(collapsed[1].parts[0].call.collapsed, true);
  assert(
    afterSize < beforeSize * 0.15,
    `expected >85% payload reduction, got ${beforeSize} -> ${afterSize}`,
  );
  // Original message is not mutated.
  assert(withTool.parts[0].kind === "tool");
  assertEquals(withTool.parts[0].call.collapsed, undefined);
  assertStrictEquals(collapseMessageTools(untouched), untouched);
});
