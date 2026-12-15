// SPDX-License-Identifier: LGPL-3.0-only
import { parsePatch } from "diff";
import type { FileDiffFact } from "@otk/contract";

type Line = Omit<FileDiffFact["hunks"][number]["lines"][number], "kind"> & {
  kind: "add" | "del" | "context";
};
type Hunk = Omit<FileDiffFact["hunks"][number], "lines"> & { lines: Line[] };

export type NativeFileDiff =
  & Omit<FileDiffFact, "status" | "hunks" | "diagnostics">
  & {
    status: "added" | "deleted" | "modified" | "moved" | "unknown";
    hunks: Hunk[];
  };

function checkoutPath(name: string): string {
  return name.replace(/^[ab]\//, "");
}

/** Native patches carry file and line facts without any highlighting. */
export function nativeDiff(text: string): NativeFileDiff[] {
  return parsePatch(text).map(function file(patch): NativeFileDiff {
    const old = checkoutPath(patch.oldFileName);
    const next = checkoutPath(patch.newFileName);
    let additions = 0, deletions = 0;
    const hunks = patch.hunks.map(function hunk(value): Hunk {
      let oldNo = value.oldStart, newNo = value.newStart;
      const lines: Line[] = [];
      for (const line of value.lines) {
        const text = line.slice(1);
        switch (line[0]) {
          case "\\":
            break;
          case "+":
            lines.push({ kind: "add", text, newNo: newNo++ });
            additions++;
            break;
          case "-":
            lines.push({ kind: "del", text, oldNo: oldNo++ });
            deletions++;
            break;
          default:
            lines.push({
              kind: "context",
              text,
              oldNo: oldNo++,
              newNo: newNo++,
            });
        }
      }
      return {
        oldStart: value.oldStart,
        oldLines: value.oldLines,
        newStart: value.newStart,
        newLines: value.newLines,
        lines,
      };
    });
    return {
      path: next === "/dev/null" ? old : next,
      oldPath: old !== next && old !== "/dev/null" ? old : undefined,
      status: old === "/dev/null"
        ? "added"
        : next === "/dev/null"
        ? "deleted"
        : old !== next
        ? "moved"
        : "modified",
      additions,
      deletions,
      hunks,
    };
  });
}
