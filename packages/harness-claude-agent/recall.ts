// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AttachmentReference,
  PromptHistoryFact,
  PromptPartFact,
  SessionID,
  UploadedAttachmentFact,
} from "@otk/contract";
import {
  AdapterFailure,
  count,
  object,
  objects,
  type ObjectValue,
  text,
} from "./failure.ts";
import type { StoredPrompt } from "./files.ts";
import { decodeID, isUUID } from "./ids.ts";
import { promptWords, syntheticUser } from "./messages.ts";
import { type ClaudeStore, isAbsent, projectPrefix } from "./store.ts";

/** How much is read for one list: enough prompts, and never without end. */
export const recallLimits = {
  prompts: 50,
  sessions: 64,
  /** Bytes searched in one session, from its end. */
  most: 8 * 1024 * 1024,
};

/** Names the session too, so an attachment is found again after a restart. */
function partID(session: string, message: string, index: number): string {
  return `${session}:${message}:${index}`;
}

export function historyEntry(
  session: string,
  { uuid, timestamp, content, origin }: StoredPrompt,
): PromptHistoryFact | undefined {
  if (syntheticUser({ origin })) return;
  const words: string[] = [], parts: PromptPartFact[] = [];
  const blocks = typeof content === "string"
    ? [{ type: "text", text: content }]
    : objects(content);
  for (const [index, block] of blocks.entries()) {
    if (block.type === "text") {
      const typed = promptWords(text(block.text) ?? "");
      if (typed === undefined) return;
      words.push(typed);
      continue;
    }
    const source = object(block.source);
    if (!source) continue;
    parts.push({
      kind: "file",
      source: "history",
      messageID: uuid,
      partID: partID(session, uuid, index),
      name: attachmentName(block),
      mime: text(source.media_type) ?? "application/octet-stream",
      size: dataSize(source),
    });
  }
  const input = words.join("\n");
  if (!input.trim() && !parts.length) return;
  const time = Date.parse(timestamp ?? "");
  return {
    input,
    mode: "normal",
    parts,
    time: Number.isFinite(time) ? time : 0,
  };
}

/** A list gets the size alone; a whole entry still has its data. */
function dataSize(source: ObjectValue): number | undefined {
  const data = text(source.data);
  if (data === undefined) return count(source.size);
  return source.type === "text"
    ? new TextEncoder().encode(data).length
    : Math.floor(data.length * 3 / 4) - (/=*$/.exec(data)?.[0].length ?? 0);
}

function attachmentName(block: ObjectValue): string {
  return text(block.title) ?? (block.type === "image" ? "Image" : "Document");
}

function same(a: PromptHistoryFact | undefined, b: PromptHistoryFact) {
  return a?.input === b.input && !a.parts.length && !b.parts.length;
}

/** What Claude Code stored as one entry, in the form of a stored prompt. */
function storedPrompt(entry: ObjectValue): StoredPrompt | undefined {
  const queued = object(entry.attachment);
  const uuid = text(queued ? queued.source_uuid : entry.uuid);
  if (!uuid || !queued && entry.type !== "user") return;
  return {
    uuid,
    timestamp: text(entry.timestamp),
    content: queued ? queued.prompt : object(entry.message)?.content,
    origin: queued ? queued.origin : entry.origin,
  };
}

/** Earlier prompts, for writing them again. */
export class PromptRecall {
  constructor(private readonly store: ClaudeStore) {}

  /** The last prompts of a folder, newest first. */
  async list(directory: string | undefined, signal: AbortSignal) {
    const { store } = this, found: PromptHistoryFact[] = [];
    const prefix = directory === undefined ? "" : projectPrefix(directory);
    const files = (await store.scan(signal)).filter(({ project }) =>
      project.startsWith(prefix)
    );
    const projects = new Map(files.map((file) => [file.id, file.project]));
    let sessions = 0;
    for await (const info of store.infos(files, signal)) {
      if (directory !== undefined && info.cwd !== directory) continue;
      const oldest = found[recallLimits.prompts - 1]?.time;
      // A file is as new as its last prompt, so older files add nothing.
      if (oldest !== undefined && info.lastModified < oldest) break;
      if (++sessions > recallLimits.sessions) break;
      const project = projects.get(info.sessionId);
      if (!project) continue;
      let rows: StoredPrompt[];
      try {
        rows = await store.files.prompts({ project, id: info.sessionId }, {
          count: recallLimits.prompts,
          most: recallLimits.most,
        }, signal);
      } catch (error) {
        if (isAbsent(error)) continue;
        throw error;
      }
      for (const row of rows) {
        const entry = historyEntry(info.sessionId, row);
        if (entry) found.push(entry);
      }
      found.sort((a, b) => b.time - a.time);
      found.splice(recallLimits.prompts);
    }
    return found.filter((entry, index) => !same(found[index - 1], entry));
  }

  async #find(session: string, message: string, signal: AbortSignal) {
    const key = await this.store.key(session, signal);
    for (const entry of await this.store.load(key, signal)) {
      const prompt = storedPrompt(entry);
      if (prompt?.uuid === message) return prompt;
    }
  }

  async entry(id: SessionID, message: string, signal: AbortSignal) {
    const { session, agent } = decodeID(id);
    if (agent !== undefined) return;
    const prompt = await this.#find(session, message, signal);
    return prompt && historyEntry(session, prompt);
  }

  async attachment(
    { message, part }: AttachmentReference,
    signal: AbortSignal,
  ): Promise<UploadedAttachmentFact> {
    const [session, owner, index] = part.split(":");
    const prompt = isUUID(session) && owner === message
      ? await this.#find(session, message, signal)
      : undefined;
    const block = objects(prompt?.content)[Number(index)];
    const source = object(block?.source), data = text(source?.data);
    if (!block || !source || data === undefined) {
      throw new AdapterFailure("absent", "That attachment is not stored.");
    }
    return {
      name: attachmentName(block),
      mime: text(source.media_type) ?? "application/octet-stream",
      dataBase64: source.type === "text"
        ? new TextEncoder().encode(data).toBase64()
        : data,
    };
  }
}
