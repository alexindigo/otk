// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DeliveryReceiptFact,
  RevertFact,
  SessionFact,
  SessionFailureFact,
  WorkEvidenceFact,
} from "@otk/contract";
import type { HistoryEntry } from "./history-types.ts";
import type { NativeSelection } from "./submission.ts";
import type { TerminalEvidence } from "./terminal-evidence.ts";

type NativeWork = Omit<WorkEvidenceFact, "items"> & {
  items?: readonly {
    id: string;
    kind: "shell" | "execution";
    label: string;
    title: string;
    startedAt?: number;
  }[];
};

interface NativeActivity extends TerminalEvidence {
  completion?: {
    pending: readonly string[];
    continuation?: readonly string[];
    confirmed?: number;
  };
  delivered?: Omit<DeliveryReceiptFact, "parentID"> & { parentID: string };
  work?: NativeWork;
  inputs?: NativeWork;
  permissions?: NativeWork;
}

/** A native row used for routing and reporting before OTK projects its index. */
export interface NativeSessionMetadata {
  id: string;
  taskCreateMarker?: string;
  parentID?: string;
  directory: string;
  projectID: string;
  checkoutRoot?: string;
  title: string;
  agent?: string;
  timeCreated: number;
  timeUpdated: number;
  archived: boolean;
  activity?: NativeActivity;
  status: "idle" | "busy" | "retry";
  activityAuthority?: "current" | "stale" | "unknown";
  retry?: SessionFact["retry"];
  attention: {
    permissions: number;
    questions: number;
    childPermissions: number;
    childQuestions: number;
    error?: string;
    errorState?: SessionFailureFact;
  };
}

export interface NativeRevertInfo
  extends Pick<RevertFact, "messageIDs" | "files"> {
  boundaryID: string;
  prompt?: HistoryEntry;
}

export interface NativeSessionRead {
  id: string;
  parentID?: string;
  directory: string;
  projectID: string;
  title: string;
  time: { created: number; updated: number };
  archived: boolean;
  selection?: Omit<NativeSelection, "selectionEdits">;
  revert?: NativeRevertInfo;
  revertCommitted?: SessionFact["revertCommitted"];
  error?: string;
  errorState?: SessionFailureFact;
}
