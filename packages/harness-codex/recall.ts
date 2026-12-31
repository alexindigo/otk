// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AttachmentReference,
  HistoryCapability,
  PromptHistoryFact,
  PromptPartFact,
  PromptPartInput,
  UploadedAttachmentFact,
} from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import type { ThreadHistory } from "./history.ts";
import { codexSessionID as ids } from "./ids.ts";
import { type ItemEntry, itemEntry, partID } from "./items.ts";
import { turnStatus, userMessageID } from "./messages.ts";
import { rootKinds } from "./sessions.ts";
import { finite, list, object, type ObjectValue, text } from "./values.ts";

/** OTK's own prompt history has the same length. */
const promptLimit = 50;
const pageThreads = 50;
const pageTurns = 50;
const pageItems = 100;
/** Threads and image sizes remembered between lists. */
const cacheLimit = 500;
/** Codex dates a thread in whole seconds, so a younger one can still change
 * without a new date. */
const settledms = 2000;
const missingImage = "attachment.missing";
const attachmentsLimit = 64 * 1024 * 1024;

type RecallPorts = {
  read(
    method: string,
    params: ObjectValue,
    signal: AbortSignal,
  ): Promise<unknown>;
  history: ThreadHistory;
  now(): number;
  /** One thread could not be read; the others still can. */
  skipped(): void;
};

type Prompt = {
  thread: string;
  turn: string;
  entry: ItemEntry;
  time: number;
};
type Image = { mime: string; dataBase64: string };
type ImageFacts = { mime: string; size: number };
type ImageOf = (index: number) => ImageFacts | undefined;
type ImageKey = { thread: string; turn: string; item: string; index: number };

export function imageData(url: unknown): Image | undefined {
  const [, mime, dataBase64] =
    /^data:([^;,]+);base64,(.*)$/s.exec(text(url) ?? "") ?? [];
  return mime && dataBase64 ? { mime, dataBase64 } : undefined;
}

export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return data.length / 4 * 3 - padding;
}

/** The part IDs of user messages name everything needed to find an image. */
export function imageKey(part: string): ImageKey {
  const [, thread, turn, item, index] =
    /^([^:]+):([^:]+):(.+):(\d+)$/.exec(part) ?? [];
  if (!thread) {
    throw new AdapterFailure("params", "That is not a Codex attachment.");
  }
  return { thread, turn, item, index: Number(index) };
}

/** Whether a summary names every prompt of its turn. Codex keeps steered
 * prompts apart, and says when it does not know them. */
export function summaryComplete(value: unknown): boolean {
  const metadata = object(object(value)?.metadata);
  return !!metadata && text(metadata.nextCursor) === undefined &&
    list(metadata.data).every((entry) => {
      const type = object(object(entry)?.record)?.type;
      return type !== "steer" && type !== "steerInlineImage";
    });
}

/** Newest first, and at most as many as OTK keeps. A fork repeats the prompts
 * of its source; they are the same prompts. */
export function newestPrompts(prompts: readonly Prompt[]): Prompt[] {
  const seen = new Set<string>();
  return [...prompts].sort((left, right) => right.time - left.time).filter(
    ({ turn, entry }) => {
      const id = userMessageID(turn, entry);
      return !seen.has(id) && seen.add(id);
    },
  ).slice(0, promptLimit);
}

export function promptParts(
  { thread, turn, entry }: Omit<Prompt, "time">,
  image: ImageOf,
): PromptPartFact[] {
  return list(entry.value.content).flatMap((value, index): PromptPartFact[] => {
    const block = object(value), path = text(block?.path);
    switch (block?.type) {
      case "text":
        return [{ kind: "text", text: text(block.text) ?? "" }];
      case "localImage":
        return path
          ? [{ kind: "file", source: "path", path, label: `@${path}` }]
          : [];
      case "image": {
        const facts = image(index);
        // An image that left the thread cannot be sent again.
        return !facts ? [] : [{
          kind: "file",
          source: "history",
          name: "Image",
          ...facts,
          messageID: userMessageID(turn, entry),
          partID: `${thread}:${partID(turn, entry.id, String(index))}`,
        }];
      }
      default:
        // Skills and mentions are also named in the text.
        return [];
    }
  });
}

function promptFact(
  prompt: Prompt,
  image: ImageOf,
): PromptHistoryFact | undefined {
  const parts = promptParts(prompt, image);
  const input = parts.flatMap((part) =>
    part.kind === "text" ? part.text ?? "" : []
  ).join("\n");
  if (!input.trim() && parts.every((part) => part.kind === "text")) return;
  return { input, mode: "normal", parts, time: prompt.time };
}

/** Remember the newest entries of a growing map. */
function remember<Value>(map: Map<string, Value>, key: string, value: Value) {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= cacheLimit) break;
    map.delete(oldest);
  }
}

/** Earlier prompts and their images, from bounded reads of thread history. */
export class Recall implements HistoryCapability {
  readonly #threads = new Map<string, { updated: number; prompts: Prompt[] }>();
  readonly #images = new Map<string, ImageFacts>();

  constructor(private readonly ports: RecallPorts) {}

  readonly list: NonNullable<HistoryCapability["list"]> = async (
    { workspace },
    { signal },
  ) => {
    let prompts: Prompt[] = [];
    for (const archived of [false, true]) {
      let cursor: string | undefined, older = false;
      do {
        const page = object(
          await this.ports.read("thread/list", {
            limit: pageThreads,
            cursor: cursor ?? null,
            archived,
            sortKey: "updated_at",
            modelProviders: [],
            sourceKinds: rootKinds,
            ...(workspace?.path && { cwd: workspace.path }),
          }, signal),
        );
        for (const row of list(page?.data)) {
          const thread = object(row), id = text(thread?.id);
          const updated = (finite(thread?.updatedAt) ?? 0) * 1000;
          // Threads come newest first: the rest has only older prompts.
          const last = prompts[promptLimit - 1];
          older = !!last && updated + 1000 <= last.time;
          if (older) break;
          if (id === undefined) continue;
          prompts = newestPrompts([
            ...prompts,
            ...await this.#readable(this.#prompts(
              id,
              updated,
              thread?.historyMode === "legacy",
              signal,
            )),
          ]);
        }
        cursor = older ? undefined : text(page?.nextCursor);
      } while (cursor);
    }
    const items: PromptHistoryFact[] = [];
    for (const prompt of prompts) {
      const fact = await this.#fact(prompt, signal);
      const last = items.at(-1);
      const repeated = last && last.input === fact?.input &&
        JSON.stringify(last.parts) === JSON.stringify(fact.parts);
      if (fact && !repeated) items.push(fact);
    }
    return { items };
  };

  readonly entry: NonNullable<HistoryCapability["entry"]> = async (
    { id, message },
    { signal },
  ) => {
    const thread = ids.decode(id);
    const turn = await this.ports.history.turnOf(thread, message, signal);
    const entry = turn?.items.find((item) =>
      item.type === "userMessage" && userMessageID(turn.id, item) === message
    );
    if (!turn || !entry) return {};
    const fact = await this.#fact({
      thread,
      turn: turn.id,
      entry,
      time: entry.startedAt ?? entry.completedAt ?? turn.startedAt ?? 0,
    }, signal);
    return fact ? { entry: fact } : {};
  };

  readonly attachment: NonNullable<HistoryCapability["attachment"]> = async (
    { ref },
    { signal },
  ) => ({ attachment: await this.image(ref, signal) });

  readonly attachments: NonNullable<HistoryCapability["attachments"]> = async (
    { refs },
    { signal },
  ) => {
    const items = [];
    let bytes = 0;
    for (const ref of refs) {
      const attachment = await this.image(ref, signal);
      bytes += base64Bytes(attachment.dataBase64);
      if (bytes > attachmentsLimit) {
        throw new AdapterFailure(
          "attachment.invalid",
          "The recalled attachments are too large together.",
        );
      }
      items.push({ ref, attachment });
    }
    return { items };
  };

  async image(
    { message, part }: AttachmentReference,
    signal: AbortSignal,
  ): Promise<UploadedAttachmentFact> {
    const key = imageKey(part);
    const entry = await this.#item(key, message, signal);
    const block = entry && userMessageID(key.turn, entry) === message
      ? object(list(entry.value.content)[key.index])
      : undefined;
    const image = imageData(block?.url);
    if (!image) {
      throw new AdapterFailure(
        missingImage,
        "That attachment is no longer in the session.",
      );
    }
    return { name: "Image", ...image };
  }

  async #item(
    { thread, turn, item }: ImageKey,
    message: string,
    signal: AbortSignal,
  ): Promise<ItemEntry | undefined> {
    try {
      const result = object(
        await this.ports.read("thread/items/read", {
          threadId: thread,
          turnId: turn,
          itemIds: [item],
        }, signal),
      );
      return itemEntry(object(list(result?.data)[0])?.item);
    } catch (error) {
      if (!(error instanceof AdapterFailure) || error.outcome !== "rejected") {
        throw error;
      }
      // An older thread serves only whole turns.
      const found = await this.ports.history.turnOf(thread, message, signal);
      return found?.items.find(({ id }) => id === item);
    }
  }

  /** Images of an earlier prompt are sent again as they were. */
  async restored(
    parts: readonly PromptPartInput[],
    signal: AbortSignal,
  ): Promise<PromptPartInput[]> {
    const restored: PromptPartInput[] = [];
    for (const part of parts) {
      const { kind, source, message, part: key } = part;
      if (kind !== "file" || source !== "history" || !message || !key) {
        restored.push(part);
        continue;
      }
      restored.push({
        kind,
        source: "upload",
        ...await this.image({ message, part: key }, signal),
      });
    }
    return restored;
  }

  /** A thread can be deleted, or be damaged, without spoiling the list. */
  async #readable(prompts: Promise<Prompt[]>): Promise<Prompt[]> {
    try {
      return await prompts;
    } catch (error) {
      if (!(error instanceof AdapterFailure) || error.outcome !== "rejected") {
        throw error;
      }
      this.ports.skipped();
      return [];
    }
  }

  /** The newest prompts of one thread. */
  async #prompts(
    thread: string,
    updated: number,
    legacy: boolean,
    signal: AbortSignal,
  ): Promise<Prompt[]> {
    const known = this.#threads.get(thread);
    if (known?.updated === updated) return known.prompts;
    let settled = this.ports.now() - updated > settledms;
    const prompts: Prompt[] = [];
    let cursor: string | undefined;
    do {
      const page = object(
        await this.ports.read("thread/turns/list", {
          threadId: thread,
          // An older thread has no facts and cannot list its items.
          itemsView: legacy ? "full" : "summary",
          deferImages: true,
          limit: pageTurns,
          cursor: cursor ?? null,
        }, signal),
      );
      for (const row of list(page?.data)) {
        const turn = object(row), id = text(turn?.id);
        if (!turn || id === undefined) continue;
        // A running turn can still be steered.
        if (turnStatus(turn.status) === "inProgress") settled = false;
        const items = legacy || summaryComplete(turn)
          ? list(turn.items)
          : await this.#items(thread, id, signal);
        const started = (finite(turn.startedAt) ?? 0) * 1000;
        const own = items.flatMap((item): Prompt[] => {
          const entry = itemEntry(item);
          if (entry?.type !== "userMessage") return [];
          const time = entry.startedAt ?? entry.completedAt ?? started;
          return [{ thread, turn: id, entry, time }];
        });
        prompts.push(...own.reverse());
        if (prompts.length >= promptLimit) break;
      }
      cursor = prompts.length < promptLimit
        ? text(page?.nextCursor)
        : undefined;
    } while (cursor);
    if (settled) remember(this.#threads, thread, { updated, prompts });
    return prompts;
  }

  /** One turn's items without the output of its tools. */
  async #items(
    thread: string,
    turn: string,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = object(
        await this.ports.read("thread/items/list", {
          threadId: thread,
          turnId: turn,
          deferImages: true,
          deferOutput: { commandExecution: true, mcpToolCall: true },
          limit: pageItems,
          cursor: cursor ?? null,
        }, signal),
      );
      items.push(...list(page?.data).map((entry) => object(entry)?.item));
      cursor = text(page?.nextCursor);
    } while (cursor);
    return items;
  }

  async #fact(
    prompt: Prompt,
    signal: AbortSignal,
  ): Promise<PromptHistoryFact | undefined> {
    const { thread, turn, entry } = prompt;
    const message = userMessageID(turn, entry);
    const images = new Map<number, ImageFacts>();
    for (const [index, block] of list(entry.value.content).entries()) {
      if (object(block)?.type !== "image") continue;
      const part = `${thread}:${partID(turn, entry.id, String(index))}`;
      const facts = this.#images.get(part) ??
        await this.#imageFacts({ message, part }, signal);
      if (facts) images.set(index, facts);
    }
    return promptFact(prompt, (index) => images.get(index));
  }

  /** OTK shows the size of an image, which only the image itself tells. */
  async #imageFacts(
    ref: AttachmentReference,
    signal: AbortSignal,
  ): Promise<ImageFacts | undefined> {
    try {
      const { mime, dataBase64 } = await this.image(ref, signal);
      const facts = { mime, size: base64Bytes(dataBase64) };
      remember(this.#images, ref.part, facts);
      return facts;
    } catch (error) {
      if (error instanceof AdapterFailure && error.code === missingImage) {
        return;
      }
      throw error;
    }
  }
}
