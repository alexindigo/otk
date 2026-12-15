// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore, TranscriptIngress } from "@otk/harness";
import { HarnessError, readTranscriptPage } from "@otk/harness";
import type { MessageFact, SessionID } from "@otk/contract";
import {
  compareTranscriptVersion,
  type ContentSession,
  type MessagePage,
} from "@otk/protocol";
import { messageFactToMessage, type ReportBridge } from "./bridge.ts";
import { omitUndefined } from "./capability-data.ts";
import {
  associatePageCatchup,
  buildMessagePage,
  enrichPageTurns,
  foldCoveredCatchup,
  pagePrompt,
  PageQuestionCut,
  pageTurnBoundaries,
} from "./message-page.ts";

export interface ReportedNativePage {
  items: readonly MessageFact[];
  older?: string;
  session?: ContentSession;
  prompt?: MessagePage["prompt"];
  questionTurns?: MessagePage["questionTurns"];
  turns?: MessagePage["turns"];
}

export type ReadNativePage = (
  id: SessionID,
  before: string | undefined,
  signal?: AbortSignal,
  foreground?: boolean,
) => Promise<ReportedNativePage>;

export type PagePublication = Pick<
  TranscriptIngress,
  "replay" | "checkpoint" | "overlay" | "pageCatchup"
>;

interface PageReadOptions {
  publication: PagePublication;
  bridge(): ReportBridge | undefined;
  read: ReadNativePage;
  session?(id: string, signal?: AbortSignal): Promise<ContentSession>;
  borrow?(id: string): () => void;
  colors?(page: MessagePage): void;
  summaries?(id: string): Parameters<typeof enrichPageTurns>[1];
}

/** Both the contract host and the temporary legacy binding acquire the same cut. */
export function reportedPageRead(
  options: PageReadOptions,
): HarnessCore["listMessages"] {
  return function listMessages(id, opts, signal) {
    const { publication } = options;
    return readTranscriptPage(
      publication.replay,
      id,
      signal,
      async function readPage() {
        const release = options.borrow?.(id);
        try {
          const session = await options.session?.(id, signal);
          const version = publication.replay.version(id);
          const capture = publication.replay.capture(id);
          let releaseEdits: (() => void) | undefined;
          try {
            const key = id as SessionID;
            const bridge = options.bridge();
            const edits = bridge?.capturePageEdits(key, capture.from.epoch);
            releaseEdits = edits?.release;
            const hadSnapshot = bridge?.hasTranscriptSnapshot(key);
            let native = await options.read(
              key,
              opts.before ?? undefined,
              signal,
              opts.foreground,
            );
            while (true) {
              signal?.throwIfAborted();
              if (
                compareTranscriptVersion(
                  version,
                  publication.replay.version(id),
                ) !== 0
              ) {
                throw new HarnessError(
                  "capture-stale",
                  "Transcript capture was replaced",
                );
              }
              const pending = edits?.join(
                native.items,
                async function reread(owned) {
                  const refreshed = await options.read(
                    key,
                    opts.before ?? undefined,
                    owned,
                  );
                  owned.throwIfAborted();
                  native = refreshed;
                  return refreshed.items;
                },
                signal,
              );
              if (!pending) break;
              await pending;
            }
            if (hadSnapshot) publication.checkpoint(id);
            const sealed = capture.seal();
            const recovering = bridge?.recovery(key, opts.retryRecovery) ?? [];
            const messages = native.items.map(function body(fact) {
              return hadSnapshot && bridge
                ? publication.overlay(bridge.projectHeldPageMessage(key, fact))
                : messageFactToMessage(key, fact);
            });
            const { catchup, sourceMessage } = associatePageCatchup(
              native.items,
              publication.pageCatchup(sealed.events, recovering),
            );
            const questions = new PageQuestionCut(
              native.items,
              function reported(body) {
                return bridge?.messageQuestions(sourceMessage(body));
              },
            );
            const coveredCatchup = hadSnapshot ? catchup : catchup.filter(
              function editedRow({ event }) {
                if (event.op === "message.upsert") {
                  return edits?.repaired.has(event.message.id);
                }
                return "messageID" in event &&
                  edits?.repaired.has(event.messageID);
              },
            );
            const cut = hadSnapshot || coveredCatchup.length
              ? foldCoveredCatchup(messages, coveredCatchup, questions)
              : { items: messages, prompt: pagePrompt(messages) };
            const presentation = native.session ?? session;
            if (!presentation) {
              throw new HarnessError(
                "unavailable",
                "Session presentation unavailable",
              );
            }
            const page = omitUndefined(buildMessagePage({
              session: presentation,
              ...cut,
              prompt: native.prompt ?? cut.prompt,
              older: native.older,
              from: capture.from,
              clock: sealed.clock,
              version,
              catchup,
              recovering,
              questionTurns: questions.turns(cut.items) ?? native.questionTurns,
              turns: native.turns ?? pageTurnBoundaries(cut.items),
            }));
            bridge?.attachHelpers(page);
            opts.publish?.(page);
            options.colors?.(page);
            return enrichPageTurns(page, options.summaries?.(id) ?? {});
          } finally {
            releaseEdits?.();
            capture.release();
          }
        } finally {
          release?.();
        }
      },
    );
  };
}
