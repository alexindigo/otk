// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  agentOf,
  finishTool,
  interruptTool,
  isOpen,
  openTool,
  resultText,
  toolFields,
} from "../tools.ts";

Deno.test("built-in tools become OTK's own kinds", () => {
  const kind = (name: string, input = {}) => toolFields(name, input).kind;
  assertEquals(
    [
      "Bash",
      "Read",
      "Glob",
      "Grep",
      "WebFetch",
      "WebSearch",
      "Skill",
      "Edit",
      "Write",
      "TodoWrite",
      "AskUserQuestion",
      "Agent",
    ].map((name) => kind(name)),
    [
      "bash",
      "read",
      "search",
      "search",
      "fetch",
      "websearch",
      "skill",
      "edit",
      "write",
      "todo",
      "question",
      "task",
    ],
  );
  assertEquals(toolFields("mcp__docs__find", { q: "x" }), {
    kind: "external",
    name: "docs: find",
    summary: "docs: find",
    input: '{"q":"x"}',
  });
});

Deno.test("an edit shows what was replaced", () => {
  const { files } = toolFields("Edit", {
    file_path: "/a",
    old_string: "one\n",
    new_string: "two\nthree\n",
  });
  assertEquals([files?.[0].additions, files?.[0].deletions], [2, 1]);
  assertEquals(files?.[0].hunks[0].lines.map(({ kind }) => kind), [
    "del",
    "add",
    "add",
  ]);
});

Deno.test("a result settles its call with the outcome Claude Code gave", () => {
  const call = openTool("c", "Bash", { command: "false" }, 1);
  assertEquals(isOpen(call), true);
  const failed = finishTool(call, {
    content: "Exit code 7\nno",
    failed: true,
    at: 2,
  });
  assertEquals([failed.status, failed.exitCode, failed.error], [
    "error",
    7,
    "Exited with code 7",
  ]);
  const denied = finishTool(call, {
    content: "No",
    failed: true,
    ended: "denied",
    at: 2,
  });
  assertEquals(denied.status, "denied");
  const stopped = finishTool(call, {
    content: "STOP and wait",
    failed: true,
    ended: "stopped",
    at: 2,
  });
  assertEquals([stopped.status, stopped.output], ["error", ""]);
  assertEquals(interruptTool(call, 3).time, { start: 1, end: 3 });
});

Deno.test("a question call keeps the answer it got", () => {
  const call = openTool("q", "AskUserQuestion", {
    questions: [{ question: "Which?", options: [{ label: "A" }] }],
  }, 1);
  const done = finishTool(call, {
    content: 'Your questions have been answered: "Which?"="A". Go on.',
    failed: false,
    at: 2,
  });
  assertEquals(done.questions?.[0].answer, ["A"]);
});

Deno.test("result content is text whatever its form", () => {
  assertEquals(resultText("plain"), "plain");
  assertEquals(
    resultText([{ type: "text", text: "a" }, { type: "image" }]),
    "a\n[image]",
  );
  assertEquals(agentOf({ agentId: "a1" }), "a1");
  assertEquals(agentOf("no"), undefined);
});
