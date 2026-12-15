// SPDX-License-Identifier: LGPL-3.0-only
import { resultFileLanguage } from "./result-file-language.ts";
import type { DiagnosticFact } from "@otk/contract";
import { nativeDiff, type NativeFileDiff } from "./native-diff.ts";
import type { RawPart } from "./types.ts";

type NativeDiagnostic = Omit<DiagnosticFact, "severity"> & {
  severity: "error" | "warning" | "info" | "hint";
};
type FileToolResult =
  | {
    tool: "edit";
    path: string;
    files: NativeFileDiff[];
    diagnostics: NativeDiagnostic[];
  }
  | {
    tool: "write";
    path: string;
    content: string;
    lang?: string;
    diagnostics: NativeDiagnostic[];
  }
  | {
    tool: "patch";
    files: (NativeFileDiff & { diagnostics: NativeDiagnostic[] })[];
  };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
function mapDiagnostics(value: unknown, path: string): NativeDiagnostic[] {
  const dict = record(value),
    rows = dict[path] ?? dict[path.replaceAll("\\", "/")];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((value) => {
    const diagnostic = record(value),
      start = record(record(diagnostic.range).start);
    if (
      typeof diagnostic.message !== "string" ||
      typeof start.line !== "number" || typeof start.character !== "number"
    ) return [];
    const severity: NativeDiagnostic["severity"] = diagnostic.severity === 1
      ? "error"
      : diagnostic.severity === 2
      ? "warning"
      : diagnostic.severity === 4
      ? "hint"
      : "info";
    return [{
      severity,
      line: start.line + 1,
      col: start.character + 1,
      message: diagnostic.message,
    }];
  });
}
export function mapFileTool(part: RawPart): FileToolResult | undefined {
  const input = part.state!.input,
    metadata = part.state!.metadata ?? {},
    path = text(input.filePath);
  if (part.tool === "edit") {
    return {
      tool: "edit" as const,
      path,
      files: text(metadata.diff)
        ? nativeDiff(text(metadata.diff)).map((file) => ({
          ...file,
          path: path || file.path,
        }))
        : [],
      diagnostics: mapDiagnostics(metadata.diagnostics, path),
    };
  }
  if (part.tool === "write") {
    return {
      tool: "write" as const,
      path,
      content: text(input.content),
      lang: resultFileLanguage(path),
      diagnostics: mapDiagnostics(metadata.diagnostics, path),
    };
  }
  if (part.tool === "apply_patch") {
    return {
      tool: "patch" as const,
      files: Array.isArray(metadata.files)
        ? metadata.files.flatMap((value) => {
          const file = record(value),
            source = text(file.filePath),
            destination = text(file.movePath) || source;
          const status: NativeFileDiff["status"] = file.type === "add"
            ? "added"
            : file.type === "delete"
            ? "deleted"
            : file.type === "move"
            ? "moved"
            : file.type === "update"
            ? "modified"
            : "unknown";
          return text(file.patch)
            ? nativeDiff(text(file.patch)).map((diff) => ({
              ...diff,
              path: destination || diff.path,
              oldPath: status === "moved"
                ? source || diff.oldPath
                : diff.oldPath,
              status: status === "unknown" ? diff.status : status,
              diagnostics: mapDiagnostics(metadata.diagnostics, destination),
            }))
            : [];
        })
        : [],
    };
  }
}
