// SPDX-License-Identifier: LGPL-3.0-only
import type { FileDiffFact } from "@otk/contract";
import { list, object, text } from "./values.ts";

type Hunk = FileDiffFact["hunks"][number];

function lines(value: string): string[] {
  const rows = value.split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows;
}

function wholeFile(content: string, kind: "add" | "del"): Hunk[] {
  const rows = lines(content);
  if (!rows.length) return [];
  const added = kind === "add";
  return [{
    oldStart: added ? 0 : 1,
    oldLines: added ? 0 : rows.length,
    newStart: added ? 1 : 0,
    newLines: added ? rows.length : 0,
    lines: rows.map((row, index) => ({
      kind,
      text: row,
      ...(added ? { newNo: index + 1 } : { oldNo: index + 1 }),
    })),
  }];
}

export function unifiedHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined, oldNo = 0, newNo = 0;
  for (const row of lines(diff)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[3]);
      hunk = {
        oldStart: oldNo,
        oldLines: Number(header[2] ?? 1),
        newStart: newNo,
        newLines: Number(header[4] ?? 1),
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    // The headers state each hunk's size; what follows it is not diff text.
    if (
      !hunk || (oldNo >= hunk.oldStart + hunk.oldLines &&
        newNo >= hunk.newStart + hunk.newLines)
    ) continue;
    const body = row.slice(1);
    if (row.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: body, newNo: newNo++ });
    } else if (row.startsWith("-")) {
      hunk.lines.push({ kind: "del", text: body, oldNo: oldNo++ });
    } else if (!row.startsWith("\\")) {
      hunk.lines.push({
        kind: "context",
        text: body,
        oldNo: oldNo++,
        newNo: newNo++,
      });
    }
  }
  return hunks;
}

export function fileChange(value: unknown): FileDiffFact {
  const change = object(value), kind = object(change?.kind);
  const path = text(change?.path), diff = text(change?.diff) ?? "";
  const target = text(kind?.move_path);
  const type = kind?.type;
  const hunks = type === "add"
    ? wholeFile(diff, "add")
    : type === "delete"
    ? wholeFile(diff, "del")
    : unifiedHunks(diff);
  const rows = hunks.flatMap((hunk) => hunk.lines);
  return {
    ...(target ? { path: target, oldPath: path } : { path }),
    status: type === "add"
      ? "added"
      : type === "delete"
      ? "deleted"
      : target
      ? "moved"
      : type === "update"
      ? "modified"
      : "unknown",
    additions: rows.filter((row) => row.kind === "add").length,
    deletions: rows.filter((row) => row.kind === "del").length,
    hunks,
  };
}

export function fileChanges(value: unknown): FileDiffFact[] {
  return list(value).map(fileChange);
}
