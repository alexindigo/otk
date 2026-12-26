// SPDX-License-Identifier: LGPL-3.0-only
import type { FileDiffFact, SessionID, ToolCallFact } from "@otk/contract";
import {
  bounded,
  count,
  object,
  objects,
  type ObjectValue,
  text,
} from "./failure.ts";

const inputLimit = 16 * 1024;
const outputLimit = 64 * 1024;
const contentLimit = 256 * 1024;

function lines(value: string): string[] {
  if (!value) return [];
  const result = value.split(/\r?\n/);
  if (value.endsWith("\n")) result.pop();
  return result;
}

/** The replaced and the new text as one hunk. Claude Code does not say where in
 * the file it is. */
export function snippetDiff(
  path: string,
  oldText: string,
  newText: string,
): FileDiffFact {
  const before = lines(bounded(oldText, contentLimit).value);
  const after = lines(bounded(newText, contentLimit).value);
  return {
    path,
    status: "modified",
    additions: after.length,
    deletions: before.length,
    hunks: [{
      oldStart: 1,
      oldLines: before.length,
      newStart: 1,
      newLines: after.length,
      lines: [
        ...before.map((text) => ({ kind: "del", text })),
        ...after.map((text) => ({ kind: "add", text })),
      ],
    }],
  };
}

export function questionChoices(input: ObjectValue) {
  return objects(input.questions).map((question) => ({
    text: text(question.question) ?? "",
    options: objects(question.options).map((option) => ({
      label: text(option.label) ?? "",
      description: text(option.description) ?? "",
    })),
  }));
}

function searchFields(mode: "glob" | "grep", input: ObjectValue) {
  return {
    kind: "search",
    mode,
    pattern: text(input.pattern),
    path: text(input.path),
  };
}

function externalFields(name: string, input: ObjectValue) {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const label = mcp ? `${mcp[1]}: ${mcp[2]}` : name;
  return {
    kind: "external",
    name: label,
    summary: text(input.description) ?? text(input.subject) ?? label,
    input: bounded(
      text(input.plan) ?? JSON.stringify(input),
      name === "ExitPlanMode" ? outputLimit : inputLimit,
    ).value,
  };
}

/** What the tool was asked to do, in OTK's own tool kinds. */
export function toolFields(
  name: string,
  input: ObjectValue,
): Pick<ToolCallFact, "kind"> & Partial<ToolCallFact> {
  const path = text(input.file_path) ?? text(input.notebook_path) ?? "";
  switch (name) {
    case "Bash":
      return {
        kind: "bash",
        command: text(input.command) ?? "",
        description: text(input.description),
        output: "",
      };
    case "Read":
      return {
        kind: "read",
        path,
        offset: count(input.offset),
        limit: count(input.limit),
        loaded: [],
      };
    case "Glob":
      return searchFields("glob", input);
    case "Grep":
      return searchFields("grep", input);
    case "WebFetch":
      return { kind: "fetch", url: text(input.url) ?? "" };
    case "WebSearch":
      return { kind: "websearch", query: text(input.query) ?? "" };
    case "Skill":
      return { kind: "skill", name: text(input.skill) ?? "" };
    case "Edit":
      return {
        kind: "edit",
        path,
        files: [
          snippetDiff(
            path,
            text(input.old_string) ?? "",
            text(input.new_string) ?? "",
          ),
        ],
        diagnostics: [],
      };
    case "Write":
      return {
        kind: "write",
        path,
        content: bounded(text(input.content) ?? "", contentLimit).value,
        diagnostics: [],
      };
    case "TodoWrite":
      return {
        kind: "todo",
        items: objects(input.todos).map((todo) => ({
          content: text(todo.content) ?? "",
          status: text(todo.status) ?? "pending",
        })),
      };
    case "AskUserQuestion":
      return { kind: "question", questions: questionChoices(input) };
    case "Task":
    case "Agent":
      return {
        kind: "task",
        agent: text(input.subagent_type),
        description: text(input.description) ?? "",
      };
    default:
      return externalFields(name, input);
  }
}

export function openTool(
  callID: string,
  name: string,
  input: ObjectValue,
  start: number,
  status: "pending" | "running" = "running",
): ToolCallFact {
  return {
    callID,
    sourceName: name,
    status,
    time: { start },
    ...toolFields(name, input),
  };
}

export interface ToolResult {
  content: unknown;
  failed: boolean;
  /** Refused before it ran, or stopped while it did. */
  ended?: "denied" | "stopped";
  at: number;
  child?: SessionID;
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return objects(content).map((block) =>
    text(block.text) ?? `[${text(block.type) ?? "content"}]`
  ).join("\n");
}

function answers(call: ToolCallFact, output: string) {
  return call.questions?.map((question) => {
    const mark = `"${question.text}"="`;
    const start = output.indexOf(mark);
    if (start < 0) return question;
    const from = start + mark.length, end = output.indexOf('"', from);
    return {
      ...question,
      answer: [output.slice(from, end < 0 ? undefined : end)],
    };
  });
}

export function finishTool(
  call: ToolCallFact,
  { content, failed, ended, at, child }: ToolResult,
): ToolCallFact {
  if (ended === "stopped") return interruptTool(call, at);
  const output = bounded(resultText(content), outputLimit);
  const exit = call.kind === "bash" && failed
    ? /^Exit code (\d+)/.exec(output.value)
    : undefined;
  const message = exit
    ? `Exited with code ${exit[1]}`
    : output.value.split("\n", 1)[0] || "The tool failed.";
  return {
    ...call,
    status: ended === "denied" ? "denied" : failed ? "error" : "completed",
    time: { ...call.time, end: at },
    output: output.value,
    ...(output.truncated && { outputTruncated: true }),
    ...(exit && { exitCode: Number(exit[1]) }),
    ...(failed && { error: message, failure: { message } }),
    ...(call.kind === "question" && !failed &&
      { questions: answers(call, output.value) }),
    ...(child && { childSessionID: child }),
  };
}

/** The tool gave no result of its own. What Claude Code stores instead is an
 * instruction to the model. */
export function interruptTool(call: ToolCallFact, at: number): ToolCallFact {
  const message = "Stopped before it finished";
  return {
    ...call,
    status: "error",
    time: { ...call.time, end: at },
    error: message,
    failure: { message },
  };
}

export function isOpen(call: ToolCallFact): boolean {
  return call.status === "pending" || call.status === "running";
}

export function agentOf(result: unknown): string | undefined {
  return text(object(result)?.agentId);
}
