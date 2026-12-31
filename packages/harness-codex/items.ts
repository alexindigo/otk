// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalActivityFact,
  PartFact,
  ToolCallFact,
  ToolStatus,
} from "@otk/contract";
import { fileChanges } from "./diff.ts";
import { codexSessionID as ids } from "./ids.ts";
import { finite, list, object, type ObjectValue, text } from "./values.ts";

/** One native item as last seen, in native order. */
export type ItemEntry = {
  id: string;
  type: string;
  value: ObjectValue;
  startedAt?: number;
  completedAt?: number;
  /** Output streamed so far, while the item has no final output. */
  output?: string;
};

const outputLimit = 256 * 1024;
/** Output of a running command is sent again on each update. */
export const liveOutputLimit = 32 * 1024;

export function commandOutput({ value, output = "" }: ItemEntry) {
  const settled = text(value.aggregatedOutput);
  if (settled !== undefined) return boundedOutput(settled);
  if (output.length <= liveOutputLimit) return { output };
  return {
    output: boundedOutput(output, liveOutputLimit).output,
    outputTruncated: true,
  };
}

export function itemEntry(value: unknown): ItemEntry | undefined {
  const item = object(value), id = text(item?.id), type = text(item?.type);
  if (!item || !id || !type) return;
  return {
    id,
    type,
    value: item,
    startedAt: finite(item.startedAtMs),
    completedAt: finite(item.completedAtMs),
  };
}

/** Providers can repeat an item ID, so the turn is part of every part ID. */
export function partID(turn: string, item: string, slot = ""): string {
  return `${turn}:${item}${slot && `:${slot}`}`;
}

/** The end of long output says what happened; the start is dropped. */
export function boundedOutput(value: string, limit = outputLimit) {
  if (value.length <= limit) return { output: value };
  let cut = value.length - limit;
  // Do not begin inside a surrogate pair.
  if (/[\uDC00-\uDFFF]/.test(value[cut])) cut++;
  return {
    output: value.slice(cut),
    outputTruncated: true,
    outputBytes: new TextEncoder().encode(value).length,
  };
}

/** Codex reports the shell it wrapped around the command. */
export function shownCommand(command: string): string {
  const inner = /^(?:\S*\/)?(?:ba|z|da)?sh -l?c (.+)$/s.exec(command)?.[1];
  if (inner && /^'[^']*'$/.test(inner)) return inner.slice(1, -1);
  if (inner && /^"(?:[^"\\]|\\.)*"$/s.test(inner)) {
    return inner.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  return inner && /^[\w./:=@%+,-]+$/.test(inner) ? inner : command;
}

function toolStatus(value: unknown, closed: boolean): ToolStatus {
  switch (value) {
    case "completed":
      return "completed";
    case "declined":
      return "denied";
    case "failed":
    case "interrupted":
      return "error";
    default:
      return closed ? "error" : "running";
  }
}

function json(value: unknown): string | undefined {
  return value == null ? undefined : JSON.stringify(value, null, 2);
}

function contentText(value: unknown): string {
  return list(value).map((entry) => {
    const block = object(entry);
    return text(block?.text) ?? `[${text(block?.type) ?? "content"}]`;
  }).join("\n");
}

function call(
  { id, value, startedAt, completedAt }: ItemEntry,
  closed: boolean,
  fields: Partial<ToolCallFact> & Pick<ToolCallFact, "kind">,
): ToolCallFact {
  const status = toolStatus(value.status, closed);
  const open = closed && status === "error" && value.status === "inProgress";
  return {
    callID: id,
    status,
    time: { start: startedAt, end: completedAt },
    ...(open && { error: "Interrupted" }),
    ...fields,
  };
}

const collabTitles: Record<string, string> = {
  spawnAgent: "Start agent",
  sendInput: "Message agent",
  sendMessage: "Message agent",
  followupTask: "Give agent more work",
  resumeAgent: "Resume agent",
  wait: "Wait for agents",
  closeAgent: "Close agent",
  interruptAgent: "Interrupt agent",
  listAgents: "List agents",
};

function toolCall(
  entry: ItemEntry,
  closed: boolean,
): ToolCallFact | undefined {
  const { type, value } = entry;
  switch (type) {
    case "commandExecution":
      return call(entry, closed, {
        kind: "bash",
        command: shownCommand(text(value.command) ?? ""),
        cwd: text(value.cwd),
        exitCode: finite(value.exitCode),
        ...commandOutput(entry),
      });
    case "fileChange":
      return call(entry, closed, {
        kind: "patch",
        files: fileChanges(value.changes),
      });
    case "webSearch":
      return call(entry, closed, {
        kind: "websearch",
        query: text(value.query) ?? "",
        status: entry.completedAt === undefined && !closed
          ? "running"
          : "completed",
      });
    case "imageView":
      return call(entry, closed, {
        kind: "read",
        path: text(value.path),
        status: "completed",
      });
    case "mcpToolCall": {
      const error = text(object(value.error)?.message);
      return call(entry, closed, {
        kind: "external",
        name: `${text(value.server) ?? "mcp"}.${text(value.tool) ?? "tool"}`,
        input: json(value.arguments),
        ...boundedOutput(contentText(object(value.result)?.content)),
        ...(error !== undefined && { error }),
      });
    }
    case "dynamicToolCall":
      return call(entry, closed, {
        kind: "external",
        name: text(value.tool) ?? "tool",
        input: json(value.arguments),
        ...boundedOutput(contentText(value.contentItems)),
      });
    case "collabAgentToolCall": {
      const tool = text(value.tool) ?? "agent";
      const title = collabTitles[tool] ?? tool;
      const receiver = text(list(value.receiverThreadIds)[0]);
      const prompt = text(value.prompt);
      if (tool === "spawnAgent") {
        return call(entry, closed, {
          kind: "task",
          title,
          description: prompt ?? title,
          ...(receiver && { childSessionID: ids.encode(receiver) }),
        });
      }
      return call(entry, closed, {
        kind: "external",
        name: title,
        ...(prompt !== undefined && { input: prompt }),
      });
    }
  }
}

function activityPart(
  id: string,
  activity:
    & Partial<ExternalActivityFact>
    & Pick<ExternalActivityFact, "kindLabel" | "title">,
): PartFact {
  return {
    kind: "external",
    id,
    name: activity.kindLabel,
    activity: {
      layout: "row",
      category: "record",
      tone: "normal",
      ...activity,
    },
  };
}

export function compactionPart(
  turn: string,
  entry: ItemEntry,
  closed: boolean,
): PartFact {
  const done = entry.completedAt !== undefined;
  const key = done ? "completed" : closed ? "interrupted" : "running";
  return {
    ...activityPart(partID(turn, entry.id), {
      kindLabel: "Compaction",
      layout: "boundary",
      category: "compaction",
      title: done
        ? "Context compacted"
        : closed
        ? "Compaction interrupted"
        : "Compacting context",
      state: {
        key,
        label: key,
        facts: { active: key === "running", terminal: key !== "running" },
      },
    }),
    content: true,
  };
}

type Rendered = { value: ObjectValue; parts: PartFact[] };
const rendered = new WeakMap<ItemEntry, Rendered>();

/** Everything one item shows in a reply. `closed`: nothing more can arrive.
 *
 * A turn is mapped again on every change, so finished items are kept. */
export function itemParts(
  turn: string,
  entry: ItemEntry,
  closed: boolean,
): PartFact[] {
  if (entry.completedAt === undefined) return renderItem(turn, entry, closed);
  const kept = rendered.get(entry);
  if (kept?.value === entry.value) return kept.parts;
  const parts = renderItem(turn, entry, closed);
  rendered.set(entry, { value: entry.value, parts });
  return parts;
}

function renderItem(
  turn: string,
  entry: ItemEntry,
  closed: boolean,
): PartFact[] {
  const { id, type, value, startedAt, completedAt } = entry;
  const key = partID(turn, id);
  const tool = toolCall(entry, closed);
  if (tool) return [{ kind: "tool", id: key, call: tool }];
  switch (type) {
    case "agentMessage":
    case "plan":
      return [{
        kind: "text",
        id: key,
        synthetic: false,
        text: text(value.text) ?? "",
      }];
    case "reasoning":
      return (["summary", "content"] as const).flatMap((group) =>
        list(value[group]).map((body, index): PartFact => ({
          kind: "reasoning",
          id: partID(turn, id, `${group}:${index}`),
          text: text(body) ?? "",
          time: { start: startedAt ?? 0, end: completedAt },
        }))
      );
    case "contextCompaction":
      return [compactionPart(turn, entry, closed)];
    case "enteredReviewMode":
      return [activityPart(key, {
        kindLabel: "Review",
        title: "Review started",
        detail: text(value.review),
      })];
    case "exitedReviewMode":
      return [{
        kind: "text",
        id: key,
        synthetic: false,
        text: text(value.review) ?? "",
      }];
    case "subAgentActivity": {
      const child = text(value.agentThreadId);
      const label = text(value.agentPath) ?? "Agent";
      return [activityPart(key, {
        kindLabel: "Agent",
        category: "delegation",
        title: `${label} ${text(value.kind) ?? "changed"}`,
        ...(child && { child: { sessionID: ids.encode(child), label } }),
      })];
    }
    case "sleep":
      return [activityPart(key, {
        kindLabel: "Wait",
        title: "Waited",
        parameters: [{
          key: "durationMs",
          label: "Milliseconds",
          value: String(finite(value.durationMs) ?? "unknown"),
        }],
      })];
    case "imageGeneration":
      return [activityPart(key, {
        kindLabel: "Image",
        category: "work",
        title: "Generated an image",
        detail: text(value.savedPath),
      })];
    default:
      // An item this adapter does not know still shows that it happened.
      return [activityPart(key, { kindLabel: "Codex", title: type })];
  }
}

function dataMime(url: string): string {
  return /^data:([^;,]+)/.exec(url)?.[1] ?? "image/*";
}

/** User content. File parts name their thread so recall can find them again. */
export function userParts(
  thread: string,
  turn: string,
  entry: ItemEntry,
): PartFact[] {
  return list(entry.value.content).flatMap((input, index): PartFact[] => {
    const block = object(input);
    if (!block) return [];
    const id = partID(turn, entry.id, String(index));
    const path = text(block.path);
    switch (block.type) {
      case "text":
        return [{
          kind: "text",
          id,
          synthetic: false,
          text: text(block.text) ?? "",
        }];
      case "image":
        return [{
          kind: "file",
          id: `${thread}:${id}`,
          name: "Image",
          mime: dataMime(text(block.url) ?? ""),
        }];
      case "localImage":
        return [{
          kind: "file",
          id: `${thread}:${id}`,
          name: path?.split("/").at(-1) || "Image",
          mime: "image/*",
          path,
        }];
      default:
        return [{
          kind: "file",
          id: `${thread}:${id}`,
          name: text(block.name) ?? path?.split("/").at(-1) ?? "Attachment",
          mime: "application/octet-stream",
          path,
        }];
    }
  });
}
