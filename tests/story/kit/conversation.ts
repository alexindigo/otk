// SPDX-License-Identifier: LGPL-3.0-only
/** One session's conversation as the server holds it, for stories about
 * reverting it: its messages, the staged revert, and the copies OTK saved of
 * earlier branches. It answers the client's reads and writes from that state.
 * A write changes the state at once, but the page hears of a changed
 * conversation only when the story says so, so a story decides whether the
 * reply or the publication reaches the page first. */
import {
  type ContentClock,
  type ContentSession,
  type HistoryEntry,
  type Message,
  promptBranchBoundary,
  promptTextBlocks,
  type RevertCommit,
  type RevertInfo,
  type RpcParams,
  type SavedBranchSummary,
} from "@otk/protocol";
import { fixturePage } from "../../support/message-pages.ts";
import {
  type FakeHost,
  type HostCall,
  hostFailure,
  type HostReply,
} from "./fake-host.ts";

/** What a host must announce for the revert controls and saved copies. */
export const REVERT_CAPABILITIES = [
  "prompt",
  "history",
  "revert",
  "restore",
  "revertCommit",
  "savedBranches",
] as const;

/** A copy the server holds: published once its capture finished. */
export interface ServerCopy extends SavedBranchSummary {
  published: boolean;
  restored: boolean;
  ids: string[];
  items: { type: string; value: unknown }[];
}

export interface Conversation {
  readonly sessionID: string;
  /** The staged revert, if there is one. */
  readonly revert: RevertInfo | undefined;
  /** The name of the staged revert that a consent is bound to. */
  boundary(): string | null;
  /** Identities of the messages a page would show now. */
  shown(): string[];
  /** Add a prompt and its finished reply (`<id>-reply`). */
  exchange(id: string, prompt: string, reply: string): void;
  /** Stage a revert to this prompt, as any client can. */
  stage(boundaryID: string): void;
  /** Clear the staged revert: the conversation is whole again. */
  restore(): void;
  /** The staged messages are gone: a prompt was sent on the shorter branch. */
  commit(at: number): void;
  /** Tell the page that the conversation changed. */
  publish(): void;
  /** Published copies, newest first. */
  copies(): ServerCopy[];
  /** The texts of the drafts a copy holds, by label. */
  drafts(copy: ServerCopy): Record<string, string>;
  /** The replies the conversation gives by itself, for scripts that hold or
   * refuse them. */
  readonly replies: {
    page(call: HostCall): HostReply;
    revert(call: HostCall): HostReply;
    restore(call: HostCall): HostReply;
    begin(call: HostCall): HostReply;
    capture(call: HostCall): HostReply;
    remove(call: HostCall): HostReply;
  };
}

/** The server's refusal of a request about a state that has passed. */
const stale = (): HostReply => ({ error: hostFailure("stale") });
const encode = (value: unknown): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
};
const decode = (data: string): string =>
  new TextDecoder().decode(
    Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
  );

export function conversation(
  host: FakeHost,
  o: { sessionID: string; directory: string },
): Conversation {
  const { sessionID, directory } = o;
  let messages: Message[] = [];
  let revert: RevertInfo | undefined;
  let committed: RevertCommit | undefined;
  let changes = 0, updated = 1;
  const prompts = new Map<string, HistoryEntry>();
  const copies = new Map<string, ServerCopy>();

  const clock = (): ContentClock => ({ epoch: `story-${changes}`, seq: 0 });
  const session = (): ContentSession => ({
    id: sessionID,
    directory,
    projectID: "project",
    title: sessionID,
    archived: false,
    time: { created: 1, updated },
    ...(revert ? { revert } : {}),
    ...(committed ? { revertCommitted: committed } : {}),
  });
  const live = () =>
    messages.filter(({ id }) => !revert?.messageIDs.includes(id));
  const changed = () => {
    changes++;
    updated++;
  };
  const own = (params: unknown) =>
    (params as { sessionID?: string }).sessionID === sessionID;

  const server: Conversation = {
    sessionID,
    get revert() {
      return revert;
    },
    boundary: () => promptBranchBoundary(session()),
    shown: () => live().map(({ id }) => id),
    exchange(id, prompt, reply) {
      const at = messages.length + 1;
      prompts.set(id, {
        input: prompt,
        mode: "normal",
        parts: [{ kind: "text", text: prompt }],
        time: at,
      });
      messages.push({
        id,
        sessionID,
        role: "user",
        time: { created: at },
        parts: [{
          id: `${id}-text`,
          kind: "text",
          synthetic: false,
          blocks: promptTextBlocks(prompt),
        }],
      }, {
        id: `${id}-reply`,
        sessionID,
        role: "assistant",
        replyTo: id,
        terminal: true,
        time: { created: at + 1, completed: at + 1 },
        agent: "build",
        model: { provider: "story", model: "story" },
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: null, write: null },
        },
        cost: null,
        interrupted: false,
        parts: [{
          id: `${id}-reply-text`,
          kind: "text",
          synthetic: false,
          blocks: promptTextBlocks(reply),
        }],
      });
      changed();
    },
    stage(boundaryID) {
      const at = messages.findIndex(({ id }) => id === boundaryID);
      const prompt = prompts.get(boundaryID);
      if (at < 0 || !prompt) throw new Error(`no prompt ${boundaryID}`);
      revert = {
        boundaryID,
        messageIDs: messages.slice(at).map(({ id }) => id),
        files: [],
        prompt,
      };
      changed();
    },
    restore() {
      revert = undefined;
      changed();
    },
    commit(at) {
      if (!revert) throw new Error("no staged revert to commit");
      messages = live();
      committed = { boundaryID: revert.boundaryID, at };
      revert = undefined;
      changed();
    },
    publish() {
      // Like the server, only a page that shows the session is told.
      if (
        !host.openSubscriptions().some((sub) => sub.sessionID === sessionID)
      ) {
        return;
      }
      host.push({
        t: "transcript.invalidated",
        sessionID,
        version: { generation: 0, revision: changes },
      });
    },
    copies: () =>
      [...copies.values()].filter(({ published }) => published)
        .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id)),
    drafts: (copy) =>
      Object.fromEntries(
        copy.items.flatMap(({ type, value }) => {
          if (type !== "draft") return [];
          const { label, value: draft } = value as {
            label: string;
            value: { input: string };
          };
          return [[label, draft.input]];
        }),
      ),
    replies: {
      page: () => ({
        result: {
          ...fixturePage(sessionID, live(), undefined, session(), clock()),
          version: { generation: 0, revision: changes },
        },
      }),
      revert(call) {
        server.stage((call.params as { messageID: string }).messageID);
        return { result: session() };
      },
      restore() {
        server.restore();
        return { result: session() };
      },
      begin(call) {
        const p = call.params as RpcParams<"savedBranches.begin">;
        // core/features/saved-branches.ts, savedBranches.begin: a copy of a
        // staged revert needs that stage, a copy after Restore needs none.
        const ids = p.restoredIDs ??
          (revert?.boundaryID === p.boundary ? revert.messageIDs : undefined);
        if (!ids || (p.restoredIDs && revert)) return stale();
        copies.set(p.id, {
          id: p.id,
          session: sessionID,
          boundary: p.boundary,
          created: p.created,
          records: 0,
          bytes: 0,
          pending: !p.restoredIDs,
          published: false,
          restored: !!p.restoredIDs,
          ids: [...ids],
          items: [],
        });
        return { result: null };
      },
      capture(call) {
        const { id, drafts } = call.params as RpcParams<
          "savedBranches.capture"
        >;
        const copy = copies.get(id);
        if (!copy || copy.published || copy.items.length !== drafts) {
          return stale();
        }
        if (
          copy.restored ? !!revert : revert?.boundaryID !== copy.boundary
        ) {
          copies.delete(id);
          return stale();
        }
        copy.items.push({ type: "session", value: session() });
        for (const message of messages) {
          if (!copy.ids.includes(message.id)) continue;
          const entry = prompts.get(message.id);
          if (entry) {
            copy.items.push({
              type: "prompt",
              value: { messageID: message.id, entry },
            });
          }
          copy.items.push({ type: "message", value: message });
        }
        copy.published = true;
        return { result: manifest(copy) };
      },
      remove(call) {
        copies.delete((call.params as { id: string }).id);
        return { result: null };
      },
    },
  };

  const published = (call: HostCall): ServerCopy | undefined => {
    const copy = copies.get((call.params as { id: string }).id);
    return copy?.published ? copy : undefined;
  };
  host
    .on("session.messages", {
      match: own,
      reply: (call) => server.replies.page(call),
    })
    .otherwise("session.get", {
      match: own,
      reply: () => ({ result: session() }),
    })
    .otherwise("session.revert", {
      match: own,
      reply: (call) => server.replies.revert(call),
    })
    .otherwise("session.restore", {
      match: own,
      reply: (call) => server.replies.restore(call),
    })
    .otherwise("savedBranches.list", {
      reply: (call) => ({
        result: own(call.params) ? server.copies().map(manifest) : [],
      }),
    })
    .otherwise("savedBranches.summary", {
      reply: (call) => {
        const copy = published(call);
        return { result: copy ? manifest(copy) : null };
      },
    })
    .otherwise("savedBranches.begin", {
      match: own,
      reply: (call) => server.replies.begin(call),
    })
    .otherwise("savedBranches.draftChunk", {
      reply: (call) => {
        const p = call.params as RpcParams<"savedBranches.draftChunk">;
        const copy = copies.get(p.id);
        // An edit extends a published copy; anything else fills a new one.
        if (!copy || copy.published !== !!p.edit) return stale();
        if (p.ordinal !== copy.items.length || p.offset || !p.last) {
          return stale();
        }
        copy.items.push({ type: p.type, value: JSON.parse(decode(p.data)) });
        return { result: null };
      },
    })
    .otherwise("savedBranches.capture", {
      match: own,
      reply: (call) => server.replies.capture(call),
    })
    .otherwise("savedBranches.read", {
      reply: (call) => {
        const { ordinal, offset } = call.params as RpcParams<
          "savedBranches.read"
        >;
        const item = published(call)?.items[ordinal];
        return {
          result: item && !offset
            ? { type: item.type, data: encode(item.value), last: true }
            : null,
        };
      },
    })
    .otherwise("savedBranches.settle", {
      reply: (call) => {
        const copy = published(call);
        if (!copy || revert?.boundaryID === copy.boundary) return stale();
        copy.pending = false;
        if (committed?.boundaryID === copy.boundary) {
          copy.committedAt ??= committed.at;
        }
        return { result: null };
      },
    })
    .otherwise("savedBranches.cancel", {
      reply: (call) => {
        const { id } = call.params as { id: string };
        if (!copies.get(id)?.published) copies.delete(id);
        return { result: null };
      },
    })
    .otherwise("savedBranches.delete", {
      reply: (call) => server.replies.remove(call),
    });
  return server;
}

/** The facts the server lists about a copy; its records are read separately. */
function manifest(copy: ServerCopy): SavedBranchSummary {
  const { id, session, boundary, created, pending, committedAt } = copy;
  return {
    id,
    session,
    boundary,
    created,
    records: copy.items.length,
    bytes: 1,
    pending,
    ...(committedAt === undefined ? {} : { committedAt }),
  };
}
