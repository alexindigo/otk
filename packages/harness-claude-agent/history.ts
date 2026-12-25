// SPDX-License-Identifier: LGPL-3.0-only
import { tryParseJson } from "@otk/json";
import type {
  SDKSessionInfo,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  MessageFact,
  SessionFact,
  SessionID,
  SessionsListInput,
} from "@otk/contract";
import { AdapterFailure, object, text } from "./failure.ts";
import { sessionAbsent } from "./files.ts";
import { decodeID, encodeID, isSessionID } from "./ids.ts";
import {
  type Conversation,
  type Frame,
  storedConversation,
} from "./messages.ts";
import {
  type ClaudeStore,
  noFolder,
  projectPrefix,
  refuse,
  type SessionFunctions,
} from "./store.ts";

const pageSize = 20;
export const untitled = "Untitled session";

export function sessionFact(info: SDKSessionInfo): SessionFact {
  const directory = info.cwd === noFolder ? undefined : info.cwd;
  const title = (info.customTitle ?? info.summary).trim().replace(/\s+/g, " ");
  return {
    id: encodeID(info.sessionId),
    ...(directory && {
      workspace: { kind: "directory", path: directory },
      nativeProject: directory,
    }),
    title: title.slice(0, 200) || untitled,
    ...(info.createdAt !== undefined && { created: info.createdAt }),
    updated: info.lastModified,
    archived: false,
  };
}

function newer(a: SessionFact, b: SessionFact): number {
  return (b.updated ?? 0) - (a.updated ?? 0) ||
    (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);
}

/** One page of sessions that arrive newest first. `extra` are sessions without
 * a file yet. Reading stops as soon as the page is full. */
export async function sessionPage(
  input: SessionsListInput,
  stored: AsyncIterable<SessionFact>,
  extra: readonly SessionFact[] = [],
) {
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new AdapterFailure("params", "Invalid session list size");
  }
  const directory = input.workspace?.path, query = input.query?.toLowerCase();
  const scope = JSON.stringify([directory, query]);
  let after: SessionFact | undefined;
  if (input.cursor !== undefined) {
    const cursor = tryParseJson<unknown[]>(input.cursor);
    if (
      !Array.isArray(cursor) || cursor[0] !== scope ||
      typeof cursor[1] !== "string" || !isSessionID(cursor[1]) ||
      typeof cursor[2] !== "number"
    ) throw new AdapterFailure("params", "Invalid session list cursor");
    after = { id: cursor[1], updated: cursor[2] };
  }
  function wanted(row: SessionFact) {
    return (directory === undefined || row.workspace?.path === directory) &&
      (!query || row.title?.toLowerCase().includes(query)) &&
      (!after || newer(after, row) < 0);
  }
  const found: SessionFact[] = [];
  for await (const row of stored) {
    if (!wanted(row)) continue;
    found.push(row);
    if (found.length > limit) break;
  }
  const known = new Set(found.map(({ id }) => id));
  const items = [
    ...found,
    ...extra.filter((row) => wanted(row) && !known.has(row.id)),
  ].sort(newer);
  const page = items.slice(0, limit), last = page.at(-1);
  return {
    items: page,
    ...(items.length > limit && last && {
      cursor: JSON.stringify([scope, last.id, last.updated ?? 0]),
    }),
  };
}

/** Pages are counted from the oldest message, so new ones never move them. */
export function messagePage(count: number, before?: string) {
  const end = before === undefined ? count : Number(before);
  if (!Number.isSafeInteger(end) || end < 0 || end > count) {
    throw new AdapterFailure("params", "Invalid history cursor");
  }
  const start = Math.max(0, end - pageSize);
  return { start, end, ...(start && { older: String(start) }) };
}

/** The SDK reads a transcript from its last compaction on. What came before is
 * still in the file, so it is read as the file stood at each compaction. The
 * parts overlap; a message counts where it comes first. */
export function compactionParts<Entry extends { type: string }>(
  entries: readonly Entry[],
): (readonly Entry[])[] {
  const cuts = entries.flatMap((entry, index) =>
    entry.type === "system" &&
      (entry as { subtype?: unknown }).subtype === "compact_boundary"
      ? [index]
      : []
  );
  return [...cuts.map((end) => entries.slice(0, end)), entries];
}

/** Reads of Claude Code's own history. Nothing here starts `claude`. */
export class ClaudeHistory {
  constructor(
    private readonly store: ClaudeStore,
    private readonly sdk: SessionFunctions,
  ) {}

  async list(
    input: SessionsListInput,
    extra: readonly SessionFact[],
    signal: AbortSignal,
  ) {
    const { store } = this, directory = input.workspace?.path;
    const prefix = directory === undefined ? "" : projectPrefix(directory);
    const files = (await store.scan(signal)).filter(({ project }) =>
      project.startsWith(prefix)
    );
    return await sessionPage(
      input,
      (async function* () {
        for await (const info of store.infos(files, signal)) {
          yield sessionFact(info);
        }
      })(),
      extra,
    );
  }

  /** The named sessions that exist; subagents come from their parent. */
  async find(ids: readonly SessionID[], signal: AbortSignal) {
    const wanted = new Set(ids.filter(isSessionID));
    const natives = [...wanted].map(decodeID);
    const sessions = [...new Set(natives.map(({ session }) => session))];
    const found: SessionFact[] = [];
    if (!sessions.length) return found;
    for await (
      const info of this.store.infos(
        await this.store.scan(signal, sessions),
        signal,
      )
    ) {
      const fact = sessionFact(info);
      const parts = natives.some(({ session, agent }) =>
          agent !== undefined && session === info.sessionId
        )
        ? await this.#agentFacts(fact, signal)
        : [];
      found.push(...[fact, ...parts].filter(({ id }) =>
        wanted.has(id)
      ));
    }
    return found;
  }

  async get(id: SessionID, signal: AbortSignal): Promise<SessionFact> {
    decodeID(id);
    const [fact] = await this.find([id], signal);
    if (!fact) throw sessionAbsent();
    return fact;
  }

  async #agents(session: string, signal: AbortSignal) {
    const key = await this.store.key(session, signal);
    const rows = await this.store.files.agents(key, signal);
    return rows.flatMap(({ subpath, meta, mtime }) => {
      const agent = /(?:^|\/)agent-([A-Za-z0-9_-]+)$/.exec(subpath)?.[1];
      return agent ? [{ agent, subpath, meta: object(meta), mtime }] : [];
    });
  }

  /** Every subagent of a session, each under the one that started it. */
  async #agentFacts(root: SessionFact, signal: AbortSignal) {
    const { session } = decodeID(root.id);
    return (await this.#agents(session, signal)).map((row): SessionFact => ({
      id: encodeID(session, row.agent),
      parentID: encodeID(session, text(row.meta?.parentAgentId)),
      workspace: root.workspace,
      nativeProject: root.nativeProject,
      title: text(row.meta?.description) || text(row.meta?.agentType) ||
        "Subagent",
      updated: row.mtime,
      archived: false,
    }));
  }

  async children(id: SessionID, signal: AbortSignal): Promise<SessionFact[]> {
    const root = await this.get(encodeID(decodeID(id).session), signal);
    return (await this.#agentFacts(root, signal)).filter(({ parentID }) =>
      parentID === id
    );
  }

  /** The stored conversation. `running` keeps its open work open. */
  async conversation(
    id: SessionID,
    signal: AbortSignal,
    running = false,
  ): Promise<Conversation> {
    const { session, agent } = decodeID(id);
    const key = await this.store.key(session, signal);
    const agents = await this.#agents(session, signal);
    const subpath = agent === undefined
      ? undefined
      : agents.find((row) => row.agent === agent)?.subpath;
    if (agent !== undefined && !subpath) throw sessionAbsent();
    const entries = await this.store.load({ ...key, subpath }, signal);
    const rows: SessionMessage[] = [];
    for (const part of compactionParts(entries)) {
      const options = {
        dir: noFolder,
        sessionStore: {
          append: refuse,
          load: () => Promise.resolve([...part]),
          listSubkeys: () => Promise.resolve(subpath ? [subpath] : []),
        },
      };
      rows.push(
        ...agent === undefined
          ? await this.sdk.getSessionMessages(session, {
            ...options,
            includeSystemMessages: true,
          })
          : await this.sdk.getSubagentMessages(session, agent, options),
      );
    }
    const calls = new Map(agents.flatMap((row) => {
      const call = text(row.meta?.toolUseId);
      return call ? [[call, encodeID(session, row.agent)] as const] : [];
    }));
    // The SDK leaves out what kind of system message it is.
    const kinds = new Map(
      entries.flatMap(({ type, uuid, subtype }) =>
        type === "system" && uuid ? [[uuid, text(subtype)] as const] : []
      ),
    );
    return storedConversation(
      rows.map((row): Frame => ({
        ...row,
        ...(row.type === "system" && { subtype: kinds.get(row.uuid) }),
      })),
      {
        child: (call) => calls.get(call),
        agent: (agentID) => encodeID(session, agentID),
      },
      running,
    );
  }
}

export function historyPage(
  conversation: Conversation,
  before?: string,
): { items: MessageFact[]; older?: string } {
  const { start, end, older } = messagePage(conversation.length, before);
  return { items: conversation.page(start, end), ...(older && { older }) };
}
