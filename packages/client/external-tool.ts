// SPDX-License-Identifier: LGPL-3.0-only
import { parseJsonIncremental, tryParseJson } from "@otk/json";
import type { ExternalCall, ToolCall } from "@otk/protocol";

const targetLimit = 120;
const detailLimit = 4000;
const targetFields = [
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
];

function decodeInput(text: string, status: ExternalCall["status"]): unknown {
  return status === "pending" && text.startsWith("{")
    ? parseJsonIncremental(text).value
    : tryParseJson(text);
}

function inputRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function singleLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function elide(text: string, limit: number): string {
  return text.length > limit
    ? `${text.slice(0, limit - 3).toWellFormed()}...`
    : text;
}

function firstLine(text: string, code = false): string | undefined {
  return text.split(/\r\n?|\n/).map((line) => line.trim()).find((line) =>
    line && (!code || !/^(?:\/\/|\/\*|\*)/.test(line))
  );
}

/** A short best-effort label for Code Mode source; never execute the input. */
function codeTarget(code: string): string | undefined {
  const search = code.match(
    /\bsearch\(\s*\{[^}]*?\b(?:namespace|query)\s*:\s*["']([^"']+)["']/,
  ) ?? code.match(/\bsearch\(\s*["']([^"']+)["']/);
  if (search) return `search(${search[1]})`;

  const calls = new Set<string>();
  for (
    const [, namespace, member, quoted] of code.matchAll(
      /\btools\.([\w$]+)(?:\.([\w$]+)|\[\s*["']([^"']+)["']\s*\])\s*\(/g,
    )
  ) {
    calls.add(`tools.${namespace}.${member ?? quoted}`);
    if (calls.size === 2) break;
  }
  if (calls.size) return [...calls].join(", ");

  const fetch = code.match(/\bfetch\(\s*["']([^"']+)["']/);
  return fetch ? `fetch ${fetch[1]}` : firstLine(code, true);
}

function argumentTarget(
  text: string,
  status: ExternalCall["status"],
): string | undefined {
  const parsed = decodeInput(text, status);
  const record = inputRecord(parsed);
  if (record) {
    const code = nonempty(record.code);
    if (code) return codeTarget(code);
    for (const field of targetFields) {
      const value = nonempty(record[field]);
      if (value) return value;
    }
    const entries = Object.entries(record);
    if (!entries.length) return;
    const scalars = entries.filter(([, value]) =>
      typeof value === "number" || typeof value === "boolean" || nonempty(value)
    ).slice(0, 3).map(([key, value]) => `${key}=${value}`);
    if (scalars.length) return scalars.join(", ");
  }
  if (parsed === null || (Array.isArray(parsed) && !parsed.length)) return;
  return firstLine(text);
}

export function externalToolTarget(call: ExternalCall): string | undefined {
  const summary = nonempty(call.summary);
  const input = nonempty(call.input);
  const target = summary && singleLine(summary) !== singleLine(call.name)
    ? summary
    : input && argumentTarget(input, call.status);
  return target ? elide(singleLine(target), targetLimit) : undefined;
}

export interface TurnPathToolDetail {
  id: string;
  heading?: string;
  input?: { label: string; text: string; language?: string };
  output?: { label: string; text: string; truncated?: boolean };
}

function inputDetail(
  label: string,
  value: string | undefined,
  language?: string,
): TurnPathToolDetail["input"] {
  const text = nonempty(value);
  return text
    ? {
      label,
      text: elide(text, detailLimit),
      ...(language ? { language } : {}),
    }
    : undefined;
}

function externalInput(call: ExternalCall): TurnPathToolDetail["input"] {
  const text = nonempty(call.input);
  if (!text) return;
  const parsed = decodeInput(text, call.status);
  const record = inputRecord(parsed);
  if (parsed === null || (record && !Object.keys(record).length)) return;
  const code = nonempty(record?.code);
  if (code) return inputDetail("Code", code, "javascript");
  return inputDetail(
    "Input",
    parsed === undefined ? text : JSON.stringify(parsed, null, 2),
    "json",
  );
}

function toolInput(call: ToolCall): TurnPathToolDetail["input"] {
  switch (call.tool) {
    case "external":
      return externalInput(call);
    case "bash":
      return inputDetail("Command", call.command, "bash");
    case "read":
    case "edit":
    case "write":
      return inputDetail("Path", call.path);
    case "search":
      return inputDetail(
        "Query",
        [nonempty(call.pattern), nonempty(call.path)].filter(Boolean).join(
          " in ",
        ),
      );
    case "fetch":
      return inputDetail("URL", call.url);
    case "websearch":
      return inputDetail("Query", call.query);
    case "patch":
      return inputDetail(
        "Paths",
        call.files.map((file) => file.path ?? file.oldPath).filter(Boolean)
          .join(
            "\n",
          ),
      );
    case "todo":
      return inputDetail(
        "Tasks",
        call.items.map((item) => item.content).join("\n"),
      );
    case "question":
      return inputDetail(
        "Questions",
        call.questions.map((question) =>
          [question.text, ...question.options.map((option) => option.label)]
            .join(
              "\n",
            )
        ).join("\n\n"),
      );
    case "task":
      return inputDetail("Task", call.description);
  }
}

function toolOutput(call: ToolCall): TurnPathToolDetail["output"] {
  const result = call.outputContent;
  const resultText = result?.kind === "text" || result?.kind === "file"
    ? nonempty(result.text)
    : undefined;
  const text = resultText ?? nonempty(call.output);
  if (!text) return;
  return {
    label: "Output",
    text: text.slice(0, detailLimit).toWellFormed(),
    truncated: text.length > detailLimit ||
      (result?.kind === "file" && result.truncated) ||
      ("outputTruncated" in call && call.outputTruncated === true),
  };
}

export function toolStopDetails(
  call: ToolCall,
): TurnPathToolDetail | undefined {
  const input = toolInput(call);
  const output = toolOutput(call);
  const title = nonempty(call.tool === "external" ? call.summary : call.title);
  const repeated = [
    call.tool === "external" ? call.name : undefined,
    input?.text,
    output?.text,
  ]
    .some((text) => text && title && singleLine(text) === singleLine(title));
  const heading = title && !repeated ? elide(title, detailLimit) : undefined;
  if (!input && !output && !heading) return;
  return {
    id: call.callID,
    ...(heading ? { heading } : {}),
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
  };
}
