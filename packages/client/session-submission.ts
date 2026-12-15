// SPDX-License-Identifier: LGPL-3.0-only
import type { InboxModel } from "./inbox.ts";
import type { IntentGroup, RequestOptions } from "./requests.ts";
import type { OutboxWriteReceipt, RequestOrigin } from "@otk/protocol";
import { refusedSend, type SendOutcome } from "./send-outcome.ts";
import type { DraftSendCapture } from "./drafts.ts";
import { reportDiagnostic, sendDiagnostic } from "./diagnostics.ts";

/** The ledger's receipt for one admitted intent. */
export type SubmissionResult = { outbox: OutboxWriteReceipt } | null;

/** Every composer send's admission into the Prompt Ledger: one target check,
 * request intent, lifetime and bookkeeping, whatever the input kind. */
export interface SessionSubmission {
  (
    action: (
      options: RequestOptions | undefined,
      dispatch: () => void,
      messageID: string,
    ) => Promise<SubmissionResult>,
    messageID: string,
    origin?: RequestOrigin,
    capture?: DraftSendCapture,
  ): Promise<SendOutcome>;
}

/** A ledger receipt means OTK has the intent; anything else did not land. */
export function ledgerOutcome(
  messageID: string,
  result: SubmissionResult,
): SendOutcome {
  return result?.outbox?.messageID === messageID
    ? { kind: "accepted", messageID }
    : {
      kind: "refused",
      reason: "OTK did not acknowledge the prompt.",
    };
}

/** Bind identity and owners before asynchronous admission; never read
 * selection. Child identities carry no window: the request owner binds the
 * current welcome at dispatch. */
export function createSessionSubmission({
  sessionID,
  directory,
  inbox,
  wrap,
  group,
  beforeDispatch,
  report = (error) => console.debug("Send bookkeeping", error),
}: {
  sessionID: string;
  directory(): Promise<string>;
  inbox:
    & Pick<InboxModel, "visit">
    & Partial<Pick<InboxModel, "acknowledgeIfUnseen">>;
  beforeDispatch?(): void;
  report?(error: unknown): void;
  /** Session-owned completion lifetime around the same real admission port. */
  wrap?<T>(action: () => Promise<T>, capture?: DraftSendCapture): Promise<T>;
  /** The request intent; a consumer without one admits without it. */
  group?(): IntentGroup;
}): SessionSubmission {
  return (action, messageID, origin = "composer", capture) => {
    const run = async (): Promise<SubmissionResult> => {
      const intent = group?.();
      const send = {
        ...intent?.options("send", sessionID),
        origin,
        presentation: "delivery-result" as const,
      };
      const visit = intent?.options("visit", sessionID);
      const seen = intent?.options("seen", sessionID);
      const trace = {
        activation: capture?.activation,
        messageID,
        request: send.intent?.key,
      };
      const result = await action(send, () => {
        beforeDispatch?.();
        sendDiagnostic("dispatch", trace);
      }, messageID);
      sendDiagnostic("receipt", {
        ...trace,
        state: result?.outbox.state.phase ?? "unconfirmed",
      });
      // Project recency bookkeeping only; native admission already has its
      // captured session identity, including when the index is cold.
      void Promise.resolve().then(directory).then(
        (path) => inbox.visit(path, visit),
      ).catch((error) => reportDiagnostic(report, error));
      if (inbox.acknowledgeIfUnseen) {
        void inbox.acknowledgeIfUnseen(sessionID, seen)
          .catch((error) => reportDiagnostic(report, error));
      }
      return result;
    };
    // A refusal before or during admission is a closed outcome, never an
    // escaped rejection.
    return (wrap ? wrap(run, capture) : run()).then(
      (result) => ledgerOutcome(messageID, result),
      refusedSend,
    );
  };
}
