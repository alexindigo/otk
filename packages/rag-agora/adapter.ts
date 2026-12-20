// SPDX-License-Identifier: LGPL-3.0-only
import {
  type RagAdapter,
  type RagAskInput,
  type RagAskResult,
  type RagBlock,
  type RagDocument,
  RagError,
  type RagHit,
  type RagKind,
  type RagReadInput,
  type RagScope,
  type RagSearchInput,
  type RagSearchResult,
  type RagStatus,
} from "@otk/rag-contract";
import {
  decodeReaderRef,
  encodeReaderRef,
  type ReaderCall,
} from "./reader-ref.ts";
import {
  endpoint,
  fetchJson,
  invalidResponse,
  validateRagBaseUrl,
} from "./url.ts";

const SOURCES = {
  dev: { kind: "session", label: "Dev sessions" },
  ops: { kind: "session", label: "Ops sessions" },
  notes: { kind: "note", label: "Notes" },
  added: { kind: "document", label: "Added" },
  maintenance: { kind: "log", label: "Maintenance logs" },
} as const;

const READERS = {
  read_session: { kind: "session", path: "/api/read/session" },
  read_note: { kind: "note", path: "/api/read/note" },
  read_addition: { kind: "document", path: "/api/read/addition" },
  read_maintenance: { kind: "log", path: "/api/read/maintenance" },
} as const;

type JsonObject = Record<string, unknown>;
type Source = keyof typeof SOURCES;

function record(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalidResponse();
  }
  return value as JsonObject;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalidResponse();
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string") invalidResponse();
  return value;
}

function optionalString(value: unknown): string | undefined {
  return value == null ? undefined : string(value);
}

function count(value: unknown, minimum = 0): number {
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum
  ) {
    invalidResponse();
  }
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") invalidResponse();
  return value;
}

function source(value: unknown): Source {
  if (typeof value !== "string" || !Object.hasOwn(SOURCES, value)) {
    invalidResponse();
  }
  return value as Source;
}

function selectedSources(
  kinds: readonly RagKind[] | undefined,
): Source[] | null {
  if (!kinds?.length) return null;
  return (Object.keys(SOURCES) as Source[]).filter((key) =>
    kinds.includes(SOURCES[key].kind)
  );
}

function validateQuery(
  query: string,
  maxLength: number,
  scope?: RagScope,
): void {
  if (scope !== undefined) {
    throw new RagError("unsupported", "Project scope is not supported.");
  }
  if (typeof query !== "string" || !query.trim() || query.length > maxLength) {
    throw new RagError("invalid", "Enter a valid search query or question.");
  }
}

function cursor(
  input: string | undefined,
  minimum: number,
): number | undefined {
  if (input === undefined) return;
  const value = Number(input);
  if (
    typeof input !== "string" || !/^(0|[1-9]\d*)$/.test(input) ||
    !Number.isSafeInteger(value) || value < minimum
  ) {
    throw new RagError("invalid", "Invalid pagination cursor.");
  }
  return value;
}

function searchLimit(value = 20): number {
  if (!Number.isFinite(value)) {
    throw new RagError("invalid", "Invalid result limit.");
  }
  return Math.max(1, Math.min(50, Math.trunc(value)));
}

function hitRef(call: unknown, kind: RagKind): string {
  try {
    const ref = encodeReaderRef(call);
    if (READERS[decodeReaderRef(ref).tool].kind === kind) return ref;
  } catch {
    invalidResponse("Knowledge search returned an invalid reader reference.");
  }
  invalidResponse("Knowledge search returned a reader for the wrong source.");
}

function normalizeHit(
  row: JsonObject,
  reader: unknown,
  location?: string,
): RagHit {
  const { kind, label: sourceLabel } = SOURCES[source(row.source)];
  return {
    id: string(row.group_id ?? row.id),
    kind,
    title: string(row.title),
    snippet: string(row.snippet),
    ref: hitRef(reader, kind),
    sourceLabel,
    location: location ?? optionalString(row.path),
    timestamp: optionalString(row.created),
    passageCount: row.passages === undefined
      ? undefined
      : array(row.passages).length,
    nativeSessionID: kind === "session"
      ? optionalString(row.session_id)
      : undefined,
  };
}

function citationReader(passage: JsonObject, key: Source): ReaderCall {
  switch (key) {
    case "dev":
    case "ops": {
      const layer = passage.layer;
      const layers =
        layer === "reasoning" || layer === "command" || layer === "change"
          ? ["conversation", layer]
          : undefined;
      return {
        tool: "read_session",
        args: {
          session_id: string(passage.session_id),
          account: key,
          around: string(passage.id),
          ...(layers && { layers }),
          ...(layer === "command" || layer === "change" ? { before: 0 } : {}),
        },
      };
    }
    case "notes":
      return {
        tool: "read_note",
        args: {
          path: string(passage.path),
          around: string(passage.id),
          scope: "section",
        },
      };
    case "added":
      return {
        tool: "read_addition",
        args: {
          id: string(passage.addition_id),
          ...(passage.reader_page == null
            ? {}
            : { page: count(passage.reader_page, 1) }),
        },
      };
    case "maintenance":
      return {
        tool: "read_maintenance",
        args: { path: string(passage.path), around: string(passage.id) },
      };
  }
}

function readerUrl(base: URL, { tool, args }: ReaderCall, page?: number): URL {
  const url = endpoint(base, READERS[tool].path);
  for (const [key, value] of Object.entries(args)) {
    if (key === "page" && tool === "read_maintenance") continue;
    for (const part of typeof value === "object" ? value : [value]) {
      url.searchParams.append(key, String(part));
    }
  }
  if (tool === "read_note" && !url.searchParams.has("scope")) {
    url.searchParams.set("scope", "section");
  }
  if (page !== undefined) url.searchParams.set("page", String(page));
  return url;
}

function block(value: unknown, label?: string): RagBlock {
  const row = record(value);
  return {
    text: string(row.text),
    label,
    matched: row.matched === undefined ? undefined : flag(row.matched),
  };
}

function readerBlocks(kind: RagKind, row: JsonObject): RagBlock[] {
  switch (kind) {
    case "session":
      return array(row.exchanges).map((value) => {
        const exchange = record(value);
        return block(
          exchange,
          [optionalString(exchange.created), optionalString(exchange.layer)]
            .filter(Boolean).join(" / ") || undefined,
        );
      });
    case "log": {
      const header = string(row.header);
      return [
        ...(header ? [{ text: header }] : []),
        ...array(row.entries).map((value) => {
          const entry = record(value);
          return block(entry, optionalString(entry.headline));
        }),
      ];
    }
    case "note":
    case "document":
      return [{ text: string(row.text) }];
  }
}

export interface AgoraRagOptions {
  baseUrl: string;
  fetch?: typeof fetch;
}

export class AgoraRagAdapter implements RagAdapter {
  readonly id = "agora";
  readonly label = "Agora RAG";
  readonly #base: URL;
  readonly #fetch: typeof fetch;

  constructor(options: AgoraRagOptions) {
    this.#base = validateRagBaseUrl(options.baseUrl);
    this.#fetch = options.fetch ?? fetch;
  }

  async status(signal?: AbortSignal): Promise<RagStatus> {
    const result = record(
      await this.#json(endpoint(this.#base, "/api/status"), signal),
    );
    const tables = array(result.tables);
    return {
      state: "available",
      label: this.label,
      message: `${tables.length} tables indexed`,
      capabilities: {
        sessions: true,
        notes: true,
        documents: true,
        logs: true,
        projectScope: false,
        ask: true,
      },
    };
  }

  async search(
    input: RagSearchInput,
    signal?: AbortSignal,
  ): Promise<RagSearchResult> {
    validateQuery(input.query, 20_000, input.scope);
    const offset = cursor(input.cursor, 0) ?? 0;
    const result = record(
      await this.#json(endpoint(this.#base, "/api/search/all"), signal, {
        query: input.query,
        sources: selectedSources(input.kinds),
        layers: ["conversation"],
        offset,
        limit: searchLimit(input.limit),
      }),
    );
    const total = count(result.total);
    const next = result.next_offset === null
      ? undefined
      : count(result.next_offset, offset + 1);
    return {
      hits: array(result.results).map((value) => {
        const hit = record(value);
        return normalizeHit(hit, hit.read_call);
      }),
      total,
      nextCursor: next === undefined ? undefined : String(next),
      issues: array(result.errors).map((value) => {
        const issue = record(value);
        return { source: string(issue.source), message: string(issue.message) };
      }),
    };
  }

  async read(input: RagReadInput, signal?: AbortSignal): Promise<RagDocument> {
    const call = decodeReaderRef(input.ref);
    const kind = READERS[call.tool].kind;
    const url = readerUrl(this.#base, call, cursor(input.cursor, 1));
    const row = record(await this.#json(url, signal));
    const page = count(row.page, 1);
    const pages = count(row.pages, page);
    const next = row.next_page === null
      ? undefined
      : count(row.next_page, page + 1);
    if (next !== undefined && next > pages) invalidResponse();
    return {
      title: string(row.title),
      kind,
      location: optionalString(
        row.project ?? row.path ?? row.filename ?? row.id,
      ),
      blocks: readerBlocks(kind, row),
      page,
      pages,
      previousCursor: page > 1 ? String(page - 1) : undefined,
      nextCursor: next === undefined ? undefined : String(next),
    };
  }

  async ask(input: RagAskInput, signal?: AbortSignal): Promise<RagAskResult> {
    validateQuery(input.question, 4000, input.scope);
    const sources = selectedSources(input.kinds);
    const result = record(
      await this.#json(endpoint(this.#base, "/api/ask"), signal, {
        question: input.question,
        stream: false,
        top_k: 8,
        ...(sources && { sources }),
      }, 120_000),
    );
    return {
      answer: string(result.answer),
      found: flag(result.found),
      warnings: array(result.warnings).map(string),
      model: optionalString(result.model),
      citations: array(result.citations).map((value) => {
        const citation = record(value);
        const passage = record(citation.passage);
        const key = source(citation.source);
        return {
          id: count(citation.id, 1),
          hit: normalizeHit(
            {
              ...passage,
              source: key,
              title: citation.title,
              snippet: citation.snippet,
            },
            citationReader(passage, key),
            optionalString(citation.location),
          ),
        };
      }),
    };
  }

  #json(url: URL, signal?: AbortSignal, body?: object, timeout = 15_000) {
    return fetchJson(this.#fetch, url, { signal, body, timeout });
  }
}
