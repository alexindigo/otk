// SPDX-License-Identifier: LGPL-3.0-only
import type { OperationContext } from "../requests.ts";
import type { RequestMetadata } from "../request-metadata.ts";

export type SessionQueueResumeOutcome =
  | "resumed"
  | "already-running"
  | "empty"
  | "unknown";

export interface SessionQueueResumeResult {
  outcome: SessionQueueResumeOutcome;
}

export const sessionQueueRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "session.resumeQueue": {
    kind: "mutation",
    pending: "Resuming queued messages",
  },
};

export interface SessionQueueRequestReceipts {
  "session-queue-resumed": SessionQueueResumeResult;
}

export interface SessionQueueCapability {
  /** Wakes an idle session so its pending native inbox items can drain. */
  resumeQueue(
    sessionID: string,
    operation?: OperationContext,
  ): Promise<SessionQueueResumeResult>;
}

export interface SessionQueueCapabilities {
  sessionQueue: SessionQueueCapability;
}

export interface SessionQueueRpcMethods {
  "session.resumeQueue": {
    params: { sessionID: string };
    result: SessionQueueResumeResult;
  };
}
