// SPDX-License-Identifier: LGPL-3.0-only
import type { FileDiffFact, RequestFact, ToolCallFact } from "@otk/contract";
import { object, type ObjectValue, text } from "./acp.ts";

export function toolName(
  update: ObjectValue,
  previous?: ToolCallFact,
): string {
  const title = text(update.title)?.trim();
  const run = title?.match(/^Run(?:ning)? (?<name>[^\s?]+)\??$/);
  return run?.groups?.name ?? (text(update.name)?.trim() ||
    previous?.sourceName || previous?.name || title || previous?.title ||
    "Tool call");
}

function firstText(row: ObjectValue | undefined, keys: readonly string[]) {
  for (const key of keys) {
    const value = text(row?.[key])?.trim();
    if (value) return value;
  }
}

function contentLines(value: string | null | undefined): string[] {
  if (!value) return [];
  const lines = value.split(/\r?\n/);
  if (value.endsWith("\n")) lines.pop();
  return lines;
}

export function snippetDiff(
  path: string,
  oldText: string | null | undefined,
  newText: string | null | undefined,
): FileDiffFact {
  const before = contentLines(oldText), after = contentLines(newText);
  const removed = before.map((text) => ({ kind: "del", text }));
  const added = after.map((text) => ({ kind: "add", text }));
  return {
    path,
    status: oldText == null
      ? "added"
      : newText == null
      ? "deleted"
      : "modified",
    additions: added.length,
    deletions: removed.length,
    hunks: [{
      oldStart: 1,
      oldLines: before.length,
      newStart: 1,
      newLines: after.length,
      lines: [...removed, ...added],
    }],
  };
}

function diffSnippet(row: ObjectValue, path: string): FileDiffFact | undefined {
  const { oldText, newText } = row;
  if (
    (oldText != null && typeof oldText !== "string") ||
    (newText != null && typeof newText !== "string") ||
    (oldText == null && newText == null)
  ) return;
  return snippetDiff(path, oldText, newText);
}

export function nativeToolFields(update: ObjectValue) {
  const input = object(update.rawInput), output = object(update.rawOutput);
  const command = firstText(input, [
    "CommandLine",
    "command_line",
    "commandLine",
    "command",
  ]) ?? firstText(output, ["commandLine", "command_line"]);
  const cwd = firstText(input, [
    "Cwd",
    "WorkingDirectory",
    "working_dir",
    "workingDir",
    "cwd",
  ]) ?? firstText(output, ["workingDir", "working_dir"]);
  const location = Array.isArray(update.locations)
    ? firstText(object(update.locations[0]), ["path"])
    : undefined;
  const inputPath = firstText(input, [
    "TargetFile",
    "target_file",
    "AbsolutePath",
    "absolute_path",
    "Path",
    "file_path",
  ]);
  const files: FileDiffFact[] = [], content: string[] = [];
  let diffPath: string | undefined;
  let hasDiff = false;
  for (const value of Array.isArray(update.content) ? update.content : []) {
    const row = object(value);
    if (row?.type === "diff") {
      hasDiff = true;
      const declaredPath = firstText(row, ["path"]);
      diffPath ??= declaredPath;
      const path = declaredPath ?? inputPath ?? location;
      const file = path && diffSnippet(row, path);
      if (file) files.push(file);
    } else if (row?.type === "content") {
      const block = object(row.content);
      if (block?.type === "text" && typeof block.text === "string") {
        content.push(block.text);
      }
    }
  }
  const combined = text(output?.combinedOutput ?? output?.combined_output);
  const contentText = content.join("\n");
  const exitCode = output?.exitCode ?? output?.exit_code;
  return {
    command,
    cwd,
    path: diffPath ?? inputPath ?? location,
    explicitPath: diffPath ?? inputPath,
    files,
    hasDiff,
    contentText: content.length ? contentText : undefined,
    combined,
    exitCode: typeof exitCode === "number" && Number.isInteger(exitCode)
      ? exitCode
      : undefined,
  };
}

function boundedToolText(value: string, limit: number) {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= limit) return { value, truncated: false };
  return {
    value: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }),
    truncated: true,
  };
}

function serialized(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    // A deeply nested or otherwise unrepresentable preview is optional.
    return undefined;
  }
}

function toolOutput(
  output: string | undefined,
  previous?: ToolCallFact,
): Pick<ToolCallFact, "output" | "outputTruncated"> {
  if (output === undefined) {
    return {
      output: previous?.output,
      ...(previous?.outputTruncated ? { outputTruncated: true } : {}),
    };
  }
  const preview = boundedToolText(output, 64 * 1024);
  return {
    output: preview.value,
    ...(preview.truncated ? { outputTruncated: true } : {}),
  };
}

function toolStatus(
  value: unknown,
  previous?: ToolCallFact,
): ToolCallFact["status"] {
  switch (value) {
    case "in_progress":
      return "running";
    case "completed":
    case "pending":
      return value;
    case "failed":
      return "error";
    default:
      return previous?.status ?? "pending";
  }
}

function externalSummary(
  title: string,
  name: string,
  path: string | undefined,
  previous?: ToolCallFact,
): string {
  // Preserve a human-readable title over a generic ACP location hint.
  if (title !== "Tool call" && title !== name) return title;
  const previousLocation = previous?.summary !== previous?.title
    ? previous?.summary
    : undefined;
  return path ?? previousLocation ?? title;
}

export function toolUpdate(
  value: unknown,
  previous?: ToolCallFact,
): ToolCallFact | undefined {
  const update = object(value);
  const callID = text(update?.toolCallId);
  if (!update || !callID) return;
  const fields = nativeToolFields(update);
  const title = text(update.title)?.trim() || previous?.title || "Tool call";
  const name = toolName(update, previous);
  const status = toolStatus(update.status, previous);
  const common = { callID, title, status, time: {} };
  const bash = previous?.kind === "bash" ? previous : undefined;
  const edit = previous?.kind === "edit" ? previous : undefined;
  const command = fields.command ?? bash?.command;
  if (command !== undefined && !edit) {
    const exitCode = fields.exitCode ?? bash?.exitCode;
    const failed = status === "completed" && exitCode !== undefined &&
      exitCode !== 0;
    const failure = failed
      ? { message: `Exited with code ${exitCode}` }
      : status === "error"
      ? bash?.failure
      : undefined;
    const output = toolOutput(fields.combined ?? fields.contentText, bash);
    return {
      ...common,
      ...output,
      kind: "bash",
      sourceName: name,
      status: failed ? "error" : status,
      command,
      output: output.output ?? "",
      cwd: fields.cwd ?? bash?.cwd,
      exitCode,
      ...(failure ? { failure } : {}),
    };
  }
  const path = fields.path ?? edit?.path;
  if (path && (edit || update.kind === "edit" || fields.hasDiff)) {
    return {
      ...common,
      kind: "edit",
      sourceName: name,
      path,
      files: fields.files.length ? fields.files : edit?.files ?? [],
      diagnostics: [],
    };
  }
  const rawInput = serialized(update.rawInput);
  const input = rawInput === undefined
    ? previous?.input
    : boundedToolText(rawInput, 16 * 1024).value;
  const output = fields.combined ??
    (fields.contentText?.trim() ? fields.contentText : undefined) ??
    text(update.rawOutput) ?? serialized(update.rawOutput);
  return {
    ...common,
    kind: "external",
    name,
    summary: fields.explicitPath ??
      externalSummary(title, name, fields.path, previous),
    ...(input !== undefined ? { input } : {}),
    ...toolOutput(output, previous),
  };
}

export function closeOpenTool(
  call: ToolCallFact,
  outcome: "completed" | "error",
  errorText = "Turn did not complete",
): ToolCallFact {
  const children = call.children?.map(function settleChild(child) {
    return closeOpenTool(child, outcome, errorText);
  });
  const changed = children?.some((child, index) =>
    child !== call.children?.[index]
  );
  const open = call.status === "pending" || call.status === "running";
  if (!open && !changed) return call;
  return {
    ...call,
    ...(changed && { children }),
    ...(open && {
      status: outcome,
      ...(outcome === "error" &&
        { error: errorText, failure: { message: errorText } }),
    }),
  };
}

type ApprovalSubject = {
  title: string;
  detail: NonNullable<RequestFact["detail"]>;
  patterns: string[];
  alwaysPatterns: [];
};

export function approvalSubject(
  tool: ObjectValue,
  tracked?: ToolCallFact,
): ApprovalSubject {
  const title = text(tool.title) ?? tracked?.title ?? "Tool permission";
  const fields = nativeToolFields(tool);
  const fallback = fields.command === undefined && fields.path === undefined;
  const command = fields.command ?? (fallback ? tracked?.command : undefined);
  if (command !== undefined) {
    const cwd = fields.cwd ?? tracked?.cwd;
    return {
      title,
      detail: { kind: "bash", command, ...(cwd ? { cwd } : {}) },
      patterns: [command],
      alwaysPatterns: [],
    };
  }
  const path = fields.path ?? tracked?.path;
  const files = fields.files.length
    ? fields.files
    : fallback
    ? tracked?.files
    : undefined;
  return {
    title,
    detail: files?.length
      ? { kind: "edit", files }
      : { kind: "generic", summary: path ?? tracked?.summary ?? title },
    patterns: path ? [path] : [],
    alwaysPatterns: [],
  };
}
