// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl } from "@std/path";
import type { PromptHistoryFact, PromptPartFact } from "@otk/contract";
import type { HistoryEntry, HistoryPart } from "./history-types.ts";
import { uploadSize } from "./native-upload.ts";
export interface StoredPart {
  id?: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  name?: string;
  filename?: string;
  mime?: string;
  url?: string;
  source?: {
    type?: string;
    clientName?: string;
    uri?: string;
    path?: string | null;
    text?: { value?: string };
  };
  state?: { input?: { command?: string } };
}

function historyPartFact(part: HistoryPart): PromptPartFact {
  if (part.kind !== "file" || part.source !== "path") return part;
  const { range, ...file } = part;
  if (!range) return file;
  const { start, end } = range;
  return end === undefined
    ? { ...file, from: start }
    : { ...file, range: { start, end } };
}

/** Preserve the difference between a bounded range and a native start-only URL. */
export function historyEntryFact(entry: HistoryEntry): PromptHistoryFact {
  return { ...entry, parts: entry.parts.map(historyPartFact) };
}
/** One mapper for SQL batches and API fallback. Inline uploads become references. */
export function historyEntry(
  messageID: string,
  time: number,
  parts: (StoredPart & { id: string; size?: number })[],
  command?: string,
): HistoryEntry | undefined {
  if (command !== undefined) {
    return {
      messageID,
      input: command,
      mode: "shell",
      parts: [{ kind: "text", text: command }],
      time,
    };
  }
  const mapped: HistoryPart[] = [];
  for (const part of parts) {
    if (part.type === "text" && !part.synthetic) {
      mapped.push({ kind: "text", text: part.text || "" });
    } else if (part.type === "agent" && part.name) {
      mapped.push({ kind: "agent", name: part.name });
    } else if (part.type === "file") {
      const data = part.url?.match(/^data:([^;]*);base64,([\s\S]*)$/);
      const size = part.size ?? (data ? uploadSize(data[2]) : undefined);
      if (size !== undefined) {
        mapped.push({
          kind: "file",
          source: "history",
          name: part.filename || "attachment",
          mime: part.mime || "application/octet-stream",
          size,
          messageID,
          partID: part.id,
        });
      } else if (part.url) {
        if (
          part.source?.type === "resource" && part.source.clientName &&
          part.source.uri
        ) {
          mapped.push({
            kind: "file",
            source: "resource",
            name: part.filename || "resource",
            mime: part.mime || "text/plain",
            server: part.source.clientName,
            uri: part.source.uri,
            label: part.source.text?.value || `@${part.filename || "resource"}`,
          });
          continue;
        }
        const url = new URL(part.url);
        if (url.protocol !== "file:") continue;
        const start = Number(url.searchParams.get("start"));
        const end = url.searchParams.has("end")
          ? Number(url.searchParams.get("end"))
          : undefined;
        mapped.push({
          kind: "file",
          source: "path",
          path: part.source?.path || fromFileUrl(url),
          label: part.source?.text?.value ||
            `@${part.filename || fromFileUrl(url)}`,
          ...(Number.isInteger(start) && start > 0 &&
              (end === undefined || Number.isInteger(end) && end >= start)
            ? { range: { start, ...(end === undefined ? {} : { end }) } }
            : {}),
        });
      }
    }
  }
  const input = mapped.filter((part) => part.kind === "text").map((part) =>
    part.text
  ).join("\n");
  if (!input.trim() && !mapped.length) return;
  return { messageID, input, mode: "normal", parts: mapped, time };
}
