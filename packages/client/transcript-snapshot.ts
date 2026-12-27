// SPDX-License-Identifier: LGPL-3.0-only
import {
  compareTranscriptVersion,
  type ContentClock,
  type ContentSession,
  isAttentionOp,
  type LatestPrompt,
  type Message,
  type MessageBodyDigest,
  type MessagePage,
  type ReplyBoundary,
  type TranscriptDelta,
  type TranscriptPosition,
} from "@otk/protocol";
import type { AcquiredWindow } from "./acquired-range.ts";
import type { CachedTranscript, CachedTranscriptFacts } from "./local-cache.ts";
import { equalRecordContent } from "./reconcile-keyed.ts";
import type { ContentState } from "./reduce.ts";

/** Step the clock only to the very next change. Repeats keep it; a gap or a
 * new epoch yields nothing, so a saved position never skips a missed change. */
export function advanceContiguousClock(
  clock: ContentClock | undefined,
  next: ContentClock,
): ContentClock | undefined {
  if (!clock || next.epoch !== clock.epoch) return;
  if (next.seq <= clock.seq) return clock;
  return next.seq === clock.seq + 1 ? next : undefined;
}

/** Whether missed changes continue exactly from the position held here. */
export function continuesFrom(
  here: TranscriptPosition | undefined,
  delta: TranscriptDelta | undefined,
): delta is TranscriptDelta {
  if (
    !here || !delta || delta.from.clock.epoch !== here.clock.epoch ||
    delta.from.clock.seq !== here.clock.seq ||
    compareTranscriptVersion(delta.from.version, here.version) !== 0
  ) return false;
  let clock: ContentClock | undefined = here.clock;
  for (const frame of delta.events) {
    const next: ContentClock | undefined = advanceContiguousClock(
      clock,
      frame.clock,
    );
    if (
      !next || next === clock || isAttentionOp(frame.event) ||
      frame.event.op === "stream.reconcile"
    ) return false;
    clock = next;
  }
  return clock.epoch === delta.clock.epoch && clock.seq === delta.clock.seq;
}

/** Remembers which held bodies are exactly as delivered. An edited message is
 * a new object, so its old digest is forgotten without bookkeeping. */
export function createBodyWitness() {
  let digests = new WeakMap<Message, string>();
  return {
    /** `shown` can keep a longer text than `wire`; then no digest fits it. */
    note(
      shown: Message | undefined,
      wire: Message,
      digest: string | undefined,
    ): void {
      if (shown && digest && equalRecordContent(shown, wire)) {
        digests.set(shown, digest);
      }
    },
    digest: (message: Message): string | undefined => digests.get(message),
    /** Newest held bodies the server may leave out of its reply. */
    offer(messages: readonly Message[], limit: number): Map<string, Message> {
      const offered = new Map<string, Message>();
      for (let i = messages.length - 1; i >= 0 && offered.size < limit; i--) {
        if (digests.has(messages[i])) offered.set(messages[i].id, messages[i]);
      }
      return offered;
    },
    /** The exact offered body, never one edited since. */
    held(
      offered: ReadonlyMap<string, Message>,
      id: string,
      digest: string,
    ): Message | undefined {
      const message = offered.get(id);
      return message && digests.get(message) === digest ? message : undefined;
    },
    list(offered: ReadonlyMap<string, Message>): MessageBodyDigest[] {
      return [...offered].map(([id, message]) => [id, digests.get(message)!]);
    },
    clear(): void {
      digests = new WeakMap();
    },
  };
}

function turnOf(message: Message): string | undefined {
  if (message.role === "user") return message.id;
  return message.replyTo ??
    (message.role === "assistant" ? message.id : undefined);
}

/** Session facts as shown now: live changes update content, not the record. */
export function currentSessionFacts(
  info: ContentSession,
  content: Pick<
    ContentState,
    "revert" | "revertCommitted" | "error" | "errorState" | "selection"
  >,
): ContentSession {
  return {
    ...info,
    revert: content.revert ?? undefined,
    revertCommitted: content.revertCommitted,
    error: content.error,
    errorState: content.errorState,
    selection: content.selection ?? info.selection,
  };
}

/** Everything a reload needs to show this transcript and continue from it. */
export function transcriptFacts(input: {
  items: readonly Message[];
  info?: ContentSession;
  content: ContentState;
  questionTurns?: MessagePage["questionTurns"];
  latestPrompt?: LatestPrompt;
  position?: TranscriptPosition;
  window?: AcquiredWindow;
  boundary(turnID: string): ReplyBoundary | undefined;
  digest(message: Message): string | undefined;
}): CachedTranscriptFacts {
  const { items, info, position, window } = input;
  const turns = new Set(items.flatMap((message) => turnOf(message) ?? []));
  const digests: Record<string, string> = {};
  for (const message of items) {
    const digest = input.digest(message);
    if (digest) digests[message.id] = digest;
  }
  return {
    info: info && currentSessionFacts(info, input.content),
    questionTurns: input.questionTurns?.filter(({ turnID }) =>
      turns.has(turnID)
    ),
    latestPrompt: input.latestPrompt,
    digests,
    // A part still being repaired has no proven body to continue from.
    ...(position && window && !input.content.recovering?.length
      ? {
        resume: {
          position,
          ...window,
          boundaries: [...turns].flatMap((id) => input.boundary(id) ?? []),
        },
      }
      : {}),
  };
}

/** The saved, proven rows as the page a server would have sent for them. */
export function savedBaselinePage(
  saved: CachedTranscript,
): (Omit<MessagePage, "older"> & Pick<AcquiredWindow, "older">) | undefined {
  const { info, resume, items } = saved;
  if (!info || !resume) return;
  const { position, first, older, boundaries } = resume;
  const start = items.findIndex(({ id }) => id === first);
  if (start < 0) return;
  const turns = Object.fromEntries(
    boundaries.map((boundary) => [boundary.turnID, { boundary }]),
  );
  return {
    sessionID: saved.sessionID,
    version: position.version,
    clock: position.clock,
    from: position.clock,
    session: info,
    items: items.slice(start),
    older,
    prompt: saved.latestPrompt,
    catchup: [],
    turns,
    questionTurns: saved.questionTurns?.filter(({ turnID }) => turnID in turns),
    helpers: {},
    recovering: [],
  };
}
