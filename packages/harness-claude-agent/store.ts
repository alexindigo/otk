// SPDX-License-Identifier: LGPL-3.0-only
import { tryParseJson } from "@otk/json";
import type {
  SDKSessionInfo,
  SessionStore,
  SessionStoreEntry,
  SessionSummaryEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { AdapterFailure, object } from "./failure.ts";
import {
  type PlaceFiles,
  sessionAbsent,
  type TranscriptFile,
  type TranscriptKey,
} from "./files.ts";

type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");
/** The SDK's session functions; passed in, so tests need not load the SDK. */
export type SessionFunctions = Pick<
  Sdk,
  | "deleteSession"
  | "foldSessionSummary"
  | "forkSession"
  | "getSessionMessages"
  | "getSubagentMessages"
  | "listSessions"
  | "renameSession"
>;

export const summaryLimits = { limit: 64 * 1024, most: 1024 * 1024 };
const batch = 32;
const transcriptBudget = 32 * 1024 * 1024;
/** Stands for "no folder recorded" where the SDK asks for a project folder. */
export const noFolder = "/otk-no-folder";

export function entries(lines: string): SessionStoreEntry[] {
  return lines.split("\n").flatMap((line) => {
    // The first and last line of a bounded read can be cut.
    const entry = line ? tryParseJson<SessionStoreEntry>(line) : undefined;
    return entry && typeof entry.type === "string" ? [entry] : [];
  });
}

async function digest(bytes: Uint8Array): Promise<string> {
  const end = new Uint8Array(bytes.subarray(-1024));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", end)).toHex();
}

type Cached = {
  offset: number;
  check: string;
  tail: Uint8Array;
  inode: number;
  entries: SessionStoreEntry[];
};

/** What Claude Code stored, read again only where a file changed. */
export class ClaudeStore {
  readonly #summaries = new Map<
    string,
    { file: TranscriptFile; summary: SessionSummaryEntry }
  >();
  readonly #transcripts = new Map<string, Cached>();
  readonly #projects = new Map<string, string>();

  constructor(
    readonly files: PlaceFiles,
    private readonly sdk: Pick<
      SessionFunctions,
      "foldSessionSummary" | "listSessions"
    >,
  ) {}

  reset() {
    this.#summaries.clear();
    this.#transcripts.clear();
    this.#projects.clear();
  }

  async scan(signal: AbortSignal, ids?: readonly string[]) {
    const files = await this.files.scan(signal, ids);
    for (const { id, project } of files) this.#projects.set(id, project);
    return files;
  }

  /** Session metadata in the order of `files`, a few files at a time. */
  async *infos(
    files: readonly TranscriptFile[],
    signal: AbortSignal,
  ): AsyncGenerator<SDKSessionInfo> {
    for (let from = 0; from < files.length; from += batch) {
      const part = files.slice(from, from + batch);
      const summaries = await this.#fold(part, signal);
      const found = new Map(
        (await this.sdk.listSessions({
          dir: noFolder,
          sessionStore: {
            append: refuse,
            load: refuse,
            listSessions: () =>
              Promise.resolve(
                summaries.map(({ sessionId, mtime }) => ({ sessionId, mtime })),
              ),
            listSessionSummaries: () => Promise.resolve(summaries),
          },
        })).map((info) => [info.sessionId, info]),
      );
      for (const { id } of part) {
        const info = found.get(id);
        if (info) yield info;
      }
    }
  }

  async #fold(files: readonly TranscriptFile[], signal: AbortSignal) {
    const stale = files.filter((file) => {
      const known = this.#summaries.get(file.id)?.file;
      return !known || known.size !== file.size || known.mtime !== file.mtime ||
        known.inode !== file.inode || known.project !== file.project;
    });
    const byID = new Map(files.map((file) => [file.id, file]));
    const rows = stale.length
      ? await this.files.summaries(
        stale.map((file) => {
          const known = this.#summaries.get(file.id)?.file;
          return {
            project: file.project,
            id: file.id,
            ...(known?.inode === file.inode && known.project === file.project &&
              known.size < file.size && { from: known.size }),
          };
        }),
        summaryLimits,
        signal,
      )
      : [];
    for (const row of rows) {
      const file = { ...byID.get(row.id)!, size: row.size, mtime: row.mtime };
      let summary = row.grown
        ? this.#summaries.get(row.id)?.summary
        : undefined;
      for (const text of row.text) {
        summary = this.sdk.foldSessionSummary(
          summary,
          { projectKey: file.project, sessionId: row.id },
          entries(text),
          { mtime: row.mtime },
        );
      }
      if (summary) this.#summaries.set(row.id, { file, summary });
    }
    return files.flatMap(({ id }) => this.#summaries.get(id)?.summary ?? []);
  }

  async key(session: string, signal: AbortSignal): Promise<TranscriptKey> {
    const known = this.#projects.get(session);
    if (known) return { project: known, id: session };
    const [file] = await this.scan(signal, [session]);
    if (!file) throw sessionAbsent();
    return { project: file.project, id: session };
  }

  /** The whole transcript; only what was added since the last read is sent. */
  async load(
    key: TranscriptKey,
    signal: AbortSignal,
  ): Promise<SessionStoreEntry[]> {
    const name = `${key.project}/${key.id}/${key.subpath ?? ""}`;
    const cached = this.#transcripts.get(name);
    const row = await this.files.load(
      key,
      cached && { offset: cached.offset, check: cached.check },
      signal,
    );
    const kept = row.offset && cached?.inode === row.inode ? cached : undefined;
    if (row.offset && !kept) {
      this.#transcripts.delete(name);
      return await this.load(key, signal);
    }
    const added = entries(new TextDecoder().decode(row.body));
    const tail = kept
      ? new Uint8Array([...kept.tail, ...row.body.subarray(-1024)])
      : row.body;
    const next: Cached = {
      offset: (kept?.offset ?? 0) + row.body.length,
      tail: new Uint8Array(tail.subarray(-1024)),
      check: await digest(tail),
      inode: row.inode,
      entries: kept ? [...kept.entries, ...added] : added,
    };
    this.#transcripts.delete(name);
    this.#transcripts.set(name, next);
    this.#evict();
    const meta = object(row.meta);
    return meta
      ? [...next.entries, { ...meta, type: "agent_metadata" }]
      : [...next.entries];
  }

  #evict() {
    let total = 0;
    for (const { offset } of this.#transcripts.values()) total += offset;
    for (const [name, { offset }] of this.#transcripts) {
      if (total <= transcriptBudget || this.#transcripts.size === 1) return;
      this.#transcripts.delete(name);
      total -= offset;
    }
  }

  /** The store the SDK's session functions use for one session. New sessions,
   * such as a fork, are kept beside it. */
  sessionStore(project: string, signal: AbortSignal): Required<
    Pick<SessionStore, "append" | "load" | "delete" | "listSubkeys">
  > {
    return {
      append: async ({ sessionId, subpath }, rows) => {
        const lines = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
        await this.files.append(
          { project, id: sessionId, subpath },
          lines,
          signal,
        );
        this.#projects.set(sessionId, project);
      },
      load: async ({ sessionId, subpath }) => {
        try {
          return await this.load({ project, id: sessionId, subpath }, signal);
        } catch (error) {
          if (isAbsent(error)) return null;
          throw error;
        }
      },
      delete: async ({ sessionId, subpath }) => {
        if (subpath !== undefined) return;
        await this.files.remove({ project, id: sessionId }, signal);
        this.#projects.delete(sessionId);
        this.#summaries.delete(sessionId);
      },
      listSubkeys: async ({ sessionId }) =>
        (await this.files.agents({ project, id: sessionId }, signal)).map((
          { subpath },
        ) => subpath),
    };
  }
}

export function isAbsent(error: unknown): boolean {
  return error instanceof AdapterFailure && error.facts?.sessionAbsent === true;
}

export function refuse(): Promise<never> {
  return Promise.reject(new Error("Not part of this read"));
}

/** The start of the folder names Claude Code can use for a directory. It only
 * narrows a search; the recorded folder decides. */
export function projectPrefix(directory: string): string {
  return directory.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200);
}
