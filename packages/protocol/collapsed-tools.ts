// SPDX-License-Identifier: LGPL-3.0-only
import { tryParseJson } from "@otk/json";
import type {
  ExternalCall,
  FileDiff,
  Message,
  Part,
  ToolBase,
  ToolCall,
} from "./content.ts";

/** Minimum byte savings required to ship a tool call collapsed instead of inline. */
export const COLLAPSED_TOOL_THRESHOLD_BYTES = 512;

const EXTERNAL_SUMMARY_LIMIT = 120;
const EXTERNAL_TARGET_FIELDS = [
  "command",
  "cmd",
  "path",
  "filePath",
  "file_path",
  "url",
  "query",
  "pattern",
  "description",
  "title",
  "name",
  "id",
] as const;

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function compactFileDiff(file: FileDiff): FileDiff {
  return {
    ...(file.path !== undefined ? { path: file.path } : {}),
    ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    hunks: [],
  };
}

function singleLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function elideSummary(text: string): string {
  const clean = singleLine(text);
  if (clean.length <= EXTERNAL_SUMMARY_LIMIT) return clean;
  let end = EXTERNAL_SUMMARY_LIMIT - 3;
  const code = clean.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${clean.slice(0, end)}...`;
}

function deriveExternalSummary(input: string): string | undefined {
  const parsed = tryParseJson(input);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.code === "string" && record.code.trim()) {
      const code = record.code;
      const search = code.match(
        /\bsearch\(\s*\{[^}]*?\b(?:namespace|query)\s*:\s*["']([^"']+)["']/,
      ) ?? code.match(/\bsearch\(\s*["']([^"']+)["']/);
      if (search) return elideSummary(`search(${search[1]})`);
      const calls = new Set<string>();
      for (
        const [, namespace, member, quoted] of code.matchAll(
          /\btools\.([\w$]+)(?:\.([\w$]+)|\[\s*["']([^"']+)["']\s*\])\s*\(/g,
        )
      ) {
        calls.add(`tools.${namespace}.${member ?? quoted}`);
        if (calls.size === 2) break;
      }
      if (calls.size) return elideSummary([...calls].join(", "));
      const fetched = code.match(/\bfetch\(\s*["']([^"']+)["']/);
      if (fetched) return elideSummary(`fetch ${fetched[1]}`);
      const firstCodeLine = code.split(/\r\n?|\n/)
        .map((line) => line.trim())
        .find((line) => line && !/^(?:\/\/|\/\*|\*)/.test(line));
      if (firstCodeLine) return elideSummary(firstCodeLine);
    }
    for (const field of EXTERNAL_TARGET_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value.trim()) {
        return elideSummary(value);
      }
    }
    const scalars = Object.entries(record)
      .filter(([, value]) =>
        typeof value === "number" || typeof value === "boolean" ||
        (typeof value === "string" && value.trim().length > 0)
      )
      .slice(0, 3)
      .map(([key, value]) => `${key}=${value}`);
    if (scalars.length) return elideSummary(scalars.join(", "));
  }
  const first = input.split(/\r\n?|\n/).map((line) => line.trim()).find(
    Boolean,
  );
  return first ? elideSummary(first) : undefined;
}

/** Whether a tool call may ship as a collapsed header summary on `session.messages`.
 * Running, pending, failed-inline, denied, question, and todo tools always ship full. */
export function isToolCollapsedEligible(call: ToolCall): boolean {
  if (call.status !== "completed") return false;
  if (call.failure !== undefined || call.error !== undefined) return false;
  if (
    call.tool === "bash" && call.exitCode !== undefined && call.exitCode !== 0
  ) {
    return false;
  }
  if (call.tool === "question" || call.tool === "todo") return false;
  if (call.children?.some((child) => !isToolCollapsedEligible(child))) {
    return false;
  }
  return true;
}

function baseSummary(call: ToolBase): ToolBase {
  return {
    callID: call.callID,
    ...(call.source !== undefined ? { source: call.source } : {}),
    ...(call.sourceName !== undefined ? { sourceName: call.sourceName } : {}),
    status: call.status,
    ...(call.title !== undefined ? { title: call.title } : {}),
    ...(call.error !== undefined ? { error: call.error } : {}),
    ...(call.failure !== undefined ? { failure: call.failure } : {}),
    time: call.time,
    ...(call.childSessionID !== undefined
      ? { childSessionID: call.childSessionID }
      : {}),
    ...(call.selectionIntent !== undefined
      ? { selectionIntent: call.selectionIntent }
      : {}),
  };
}

function stripToolFields(
  call: ToolCall,
  thresholdBytes: number,
): ToolCall {
  const base = baseSummary(call);
  switch (call.tool) {
    case "bash":
      return {
        ...base,
        tool: "bash",
        command: call.command,
        ...(call.description !== undefined
          ? { description: call.description }
          : {}),
        ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
        output: "",
        ...(call.exitCode !== undefined ? { exitCode: call.exitCode } : {}),
        ...(call.outputBytes !== undefined
          ? { outputBytes: call.outputBytes }
          : {}),
        ...(call.outputTruncated !== undefined
          ? { outputTruncated: call.outputTruncated }
          : {}),
      };
    case "read":
      return {
        ...base,
        tool: "read",
        path: call.path,
        ...(call.offset !== undefined ? { offset: call.offset } : {}),
        ...(call.limit !== undefined ? { limit: call.limit } : {}),
        loaded: [],
      };
    case "search":
      return {
        ...base,
        tool: "search",
        mode: call.mode,
        ...(call.pattern !== undefined ? { pattern: call.pattern } : {}),
        ...(call.path !== undefined ? { path: call.path } : {}),
        ...(call.matches !== undefined ? { matches: call.matches } : {}),
      };
    case "fetch":
      return {
        ...base,
        tool: "fetch",
        url: call.url,
        ...(call.format !== undefined ? { format: call.format } : {}),
      };
    case "websearch":
      return {
        ...base,
        tool: "websearch",
        query: call.query,
        ...(call.provider !== undefined ? { provider: call.provider } : {}),
      };
    case "skill":
      return {
        ...base,
        tool: "skill",
        name: call.name,
      };
    case "task":
      return {
        ...base,
        tool: "task",
        ...(call.agent !== undefined ? { agent: call.agent } : {}),
        description: call.description,
        ...(call.progress !== undefined ? { progress: call.progress } : {}),
        ...(call.duration !== undefined ? { duration: call.duration } : {}),
      };
    case "edit":
      return {
        ...base,
        tool: "edit",
        path: call.path,
        files: call.files.map(compactFileDiff),
        diagnostics: [],
      };
    case "write":
      return {
        ...base,
        tool: "write",
        path: call.path,
        content: "",
        ...(call.lang !== undefined ? { lang: call.lang } : {}),
        diagnostics: [],
      };
    case "patch":
      return {
        ...base,
        tool: "patch",
        files: call.files.map(compactFileDiff),
      };
    case "external": {
      const stripInput = call.input !== undefined &&
        utf8Bytes(call.input) > thresholdBytes;
      let summary = call.summary;
      if (
        stripInput &&
        (!summary.trim() ||
          singleLine(summary) === singleLine(call.name))
      ) {
        summary = deriveExternalSummary(call.input!) ?? summary;
      }
      const next: ExternalCall = {
        ...base,
        tool: "external",
        name: call.name,
        summary,
        ...(!stripInput && call.input !== undefined
          ? { input: call.input }
          : {}),
        ...(call.outputTruncated !== undefined
          ? { outputTruncated: call.outputTruncated }
          : {}),
      };
      return next;
    }
    case "question":
    case "todo":
    default:
      return call;
  }
}

/** Return a lightweight collapsed summary when stripping bulky tool details saves
 * at least `thresholdBytes` on the wire; otherwise return the original call. */
export function collapseToolCall(
  call: ToolCall,
  thresholdBytes = COLLAPSED_TOOL_THRESHOLD_BYTES,
): ToolCall {
  if (call.collapsed || !isToolCollapsedEligible(call)) return call;
  const fullBytes = utf8Bytes(JSON.stringify(call));
  const stripped = stripToolFields(call, thresholdBytes);
  const strippedBytes = utf8Bytes(JSON.stringify(stripped));
  const detailBytes = Math.max(0, fullBytes - strippedBytes);
  if (detailBytes === 0) return call;
  const collapsed: ToolCall = {
    ...stripped,
    collapsed: true,
    detailBytes,
  };
  const wireBytes = utf8Bytes(JSON.stringify(collapsed));
  if (fullBytes - wireBytes < thresholdBytes) return call;
  return collapsed;
}

export interface CollapseMessagesOptions {
  thresholdBytes?: number;
  onCollapsed?: (messageID: string, originalPart: Part) => void;
}

/** Collapse eligible bulky tool parts inside one message without mutating the input. */
export function collapseMessageTools(
  message: Message,
  options?: CollapseMessagesOptions,
): Message {
  let parts: Part[] | undefined;
  for (let i = 0; i < message.parts.length; i++) {
    const part = message.parts[i];
    if (part.kind !== "tool") continue;
    const collapsed = collapseToolCall(part.call, options?.thresholdBytes);
    if (collapsed === part.call) continue;
    options?.onCollapsed?.(message.id, part);
    if (!parts) parts = message.parts.slice();
    parts[i] = { ...part, call: collapsed };
  }
  return parts ? { ...message, parts } : message;
}

/** Collapse eligible bulky tool parts across a message list, preserving references
 * for messages that have nothing to strip. */
export function collapseMessagesTools(
  items: readonly Message[],
  options?: CollapseMessagesOptions,
): Message[] {
  let changed = false;
  const next = items.map((message) => {
    const collapsed = collapseMessageTools(message, options);
    if (collapsed !== message) changed = true;
    return collapsed;
  });
  return changed ? next : items as Message[];
}
