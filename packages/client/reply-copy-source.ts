// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Message,
  MessagePage,
  MessageSnapshotScope,
  Part,
  ReplyBoundary,
} from "@otk/protocol";
import { RequestFailure } from "./failures.ts";
import type { RequestOptions } from "./requests.ts";
type Reply = Extract<Message, { role: "assistant" }>;

/** A partial grouped reply cannot be reconstructed from its visible tail. */
export function exactReplyBody(messageID: string, boundary?: ReplyBoundary) {
  return boundary?.complete === true && boundary.firstID === messageID &&
    boundary.lastID === messageID;
}

/** A reply copy-source prefetch requires a live server baseline; clockless
 * cached previews have no live server contexts yet. */
export function canPrepareReplyCopySource(input: {
  selected: boolean;
  hasBaseline: boolean;
  syncState: "idle" | "cached" | "live";
  messageID: string;
  boundary?: ReplyBoundary;
}): boolean {
  return input.selected && input.hasBaseline &&
    input.syncState !== "cached" &&
    exactReplyBody(input.messageID, input.boundary);
}

/** Speculative copy-source reads run in the background so hover/focus prefetch
 * never enters request custody or projects a generic failure notice. */
export function snapshotPageRequestOptions(
  signal: AbortSignal,
  scope?: MessageSnapshotScope,
): RequestOptions {
  return scope?.bodyOnly ? { signal, presentation: "background" } : { signal };
}

/** Copy source is scoped to one reply, and never enters resident history. */
export function createReplyCopySource(
  read: (messageID: string) => Promise<MessagePage>,
  changed: () => void,
) {
  const records = new WeakMap<Message, {
    text?: string;
    work: Promise<void>;
    current(): boolean;
  }>();
  return {
    text(message: Message) {
      const record = records.get(message);
      return record?.current() ? record.text : undefined;
    },
    prepare(
      message: Reply,
      project: (part: Part) => string | undefined,
      current: () => boolean,
    ): Promise<void> {
      const existing = records.get(message);
      if (existing?.current()) return existing.work;
      const record: NonNullable<ReturnType<typeof records.get>> = {
        current,
        work: read(message.id).then((page) => {
          if (!current()) return;
          const [body] = page.items;
          if (
            page.items.length !== 1 || body?.id !== message.id ||
            body.role !== "assistant" || body.replyTo !== message.replyTo
          ) {
            records.delete(message);
            return;
          }
          record.text = body.parts.map(project).filter(Boolean).join("\n\n");
          changed();
        }, (cause) => {
          if (!current()) return;
          if (
            cause instanceof RequestFailure &&
            cause.failure.code === "unsupported"
          ) return;
          records.delete(message);
          throw cause;
        }),
      };
      records.set(message, record);
      return record.work;
    },
  };
}
