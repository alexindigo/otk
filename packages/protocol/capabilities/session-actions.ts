// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentSession, ModelRef } from "../content.ts";
import type { OperationContext } from "../requests.ts";
import type { CreatedSessionReceipt } from "../rpc.ts";
import type { RequestMetadata } from "../request-metadata.ts";
export const sessionActionsRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "session.rename": {
    kind: "mutation",
    pending: "Renaming session",
    choiceCustody: true,
  },
  "session.delete": {
    kind: "mutation",
    pending: "Deleting session",
    choiceCustody: true,
  },
  "session.fork": {
    kind: "mutation",
    pending: "Forking session",
    choiceCustody: true,
  },
  "session.compact": { kind: "mutation", pending: "Compacting session" },
  "session.archive": {
    kind: "mutation",
    pending: "Archiving session",
    choiceCustody: true,
  },
};
export interface SessionActionsRequestReceipts {
  "command-skill-activated": { sessionID: string; skillID: string };
  "session-renamed": CreatedSessionReceipt;
  "session-deleted": { completed: true };
  "session-compacted": { completed: true };
  "session-archived": CreatedSessionReceipt;
  "session-selection": {
    sessionID: string;
    agent?: string;
    model?: { provider: string; model: string };
    variant?: string;
  };
}

export interface SessionActionsCapability {
  rename(
    sessionID: string,
    title: string,
    operation?: OperationContext,
  ): Promise<ContentSession>;
  remove(sessionID: string, operation?: OperationContext): Promise<void>;
  /** Include through and everything before it; absent = visible conversation. */
  fork(
    sessionID: string,
    through?: string,
    operation?: OperationContext,
  ): Promise<ContentSession>;
  /** Admits compaction; ordinary session events report its completion.
   * Compaction never changes the applied selection: `model` is only the
   * identity a harness may need when the session has no applied model. */
  compact(
    sessionID: string,
    model: ModelRef,
    operation?: OperationContext,
  ): Promise<void>;
}
export interface SessionActionsCapabilities {
  sessionActions: SessionActionsCapability;
  sessionArchive: {
    archive(
      sessionID: string,
      archived: boolean,
      operation?: OperationContext,
    ): Promise<ContentSession>;
  };
}
export interface SessionActionsRpcMethods {
  "session.archive": {
    params: { sessionID: string; archived: boolean };
    result: ContentSession;
  };
  "session.rename": {
    params: { sessionID: string; title: string };
    result: ContentSession;
  };
  "session.delete": { params: { sessionID: string }; result: null };
  "session.fork": {
    params: { sessionID: string; through?: string };
    result: ContentSession;
  };
  "session.compact": {
    params: { sessionID: string; model: ModelRef };
    result: null;
  };
}
