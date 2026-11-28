// SPDX-License-Identifier: LGPL-3.0-only
import type { InboxModel } from "./inbox.ts";
import type { ClientTabs } from "./tabs.ts";
import type { IntentGroup, RequestOptions } from "./requests.ts";
import {
  ascendingID,
  type RequestOrigin,
  type SubmissionReceipt,
} from "@otk/protocol";
import type {
  QueueAdmission,
  SavedSend,
  SendCustody,
  SendDispatch,
  SessionDelivery,
} from "./session-delivery.ts";
import type { PendingSend } from "./pending-send.ts";
import { refusedSend, type SendOutcome } from "./send-outcome.ts";
import type { DraftSendCapture } from "./drafts.ts";
import { reportDiagnostic, sendDiagnostic } from "./diagnostics.ts";

export interface RestoredSubmission {
  saved: SavedSend & Required<Pick<SavedSend, "messageID" | "intent">>;
  custody?: SendCustody;
}

/** Every session submission, independent of its mode-specific transport. */
export interface SessionSubmission {
  (
    action: (
      options: RequestOptions | undefined,
      dispatch: () => void,
      messageID: string,
      track?: SendDispatch["track"],
    ) => Promise<SubmissionReceipt | null>,
    origin?: RequestOrigin | RestoredSubmission,
    entry?: PendingSend,
    capture?: DraftSendCapture,
    queue?: QueueAdmission,
  ): Promise<SendOutcome>;
}

/** Bind identity and owners before asynchronous admission; never read selection.
 * Child identities carry no window: the request owner binds current welcome at dispatch. */
export function createSessionSubmission({
  sessionID,
  directory,
  inbox,
  tabs,
  wrap,
  group,
  delivery,
  beforeDispatch,
  report = (error) => console.debug("Send bookkeeping", error),
}: {
  sessionID: string;
  directory(): Promise<string>;
  inbox: Pick<InboxModel, "visit">;
  tabs(directory: string): Pick<ClientTabs, "ensureTask">;
  beforeDispatch?(): void;
  report?(error: unknown): void;
  /** Session-owned completion lifetime around the same real admission port. */
  wrap?<T>(
    action: () => Promise<T>,
    capture?: DraftSendCapture,
    restored?: boolean,
  ): Promise<T>;
  group?(): IntentGroup;
  delivery:
    & Pick<SessionDelivery, "send">
    & Partial<Pick<SessionDelivery, "restore">>;
}): SessionSubmission {
  const admit = async (
    action: Parameters<SessionSubmission>[0],
    dispatch: SendDispatch,
    messageID: string,
    origin: RequestOrigin,
    activation?: string,
    restored?: RestoredSubmission["saved"],
  ): Promise<SubmissionReceipt | null> => {
    const intent = restored ? undefined : group?.();
    const promotion = intent?.options("promote", sessionID);
    const send = {
      ...(restored
        ? { intent: restored.intent, owner: sessionID }
        : intent?.options("send", sessionID)),
      origin,
      presentation: "delivery-result" as const,
    };
    const visit = intent?.options("visit", sessionID);
    const trace = { activation, messageID, request: send.intent?.key };
    // Resolve project identity for bookkeeping only. Native admission already
    // has its captured session identity, including when the index is cold.
    let project: Promise<string | undefined> | undefined;
    const bookkeep = () => {
      project ??= Promise.resolve().then(directory).catch((error) => {
        reportDiagnostic(report, error);
        return undefined;
      });
      return project;
    };
    const promote = () => {
      if (project) return;
      void bookkeep().then((path) => {
        if (path !== undefined) {
          return tabs(path).ensureTask(sessionID, promotion);
        }
      }).catch((error) => reportDiagnostic(report, error));
    };
    const result = await action(
      send,
      () => {
        beforeDispatch?.();
        dispatch(send.intent);
        sendDiagnostic("dispatch", trace);
        promote();
      },
      messageID,
      dispatch.track,
    );
    sendDiagnostic("receipt", {
      ...trace,
      state: result?.state ?? "unconfirmed",
    });
    promote();
    void bookkeep().then((path) => {
      if (path !== undefined) return inbox.visit(path, visit);
    }).catch((error) => reportDiagnostic(report, error));
    return result;
  };
  return (action, origin = "composer", entry, capture, queue) => {
    if (typeof origin !== "string") {
      const { saved, custody } = origin;
      if (!delivery.restore) {
        return Promise.resolve(
          refusedSend(new Error("This submission port cannot restore sends.")),
        );
      }
      return delivery.restore(saved, undefined, custody, (dispatch) => {
        const run = () =>
          admit(
            action,
            dispatch,
            saved.messageID,
            "composer",
            undefined,
            saved,
          );
        return wrap ? wrap(run, undefined, true) : run();
      }, queue);
    }
    const messageID = entry?.message.id ?? ascendingID("msg");
    let settle: ReturnType<DraftSendCapture["take"]>;
    return delivery.send(
      (dispatch) => {
        const run = () =>
          admit(action, dispatch, messageID, origin, capture?.activation);
        return wrap ? wrap(run, capture) : run();
      },
      entry,
      messageID,
      capture && {
        admit(id, check, intent) {
          settle = capture.take(id, check, intent);
          if (!settle) {
            throw new Error("The captured draft is no longer active.");
          }
        },
        outcome: (outcome) => settle?.(outcome),
        recovery: () => capture.recovery?.(messageID),
      },
      queue,
    );
  };
}
