// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  SessionFact,
  WorkEvidenceFact,
} from "@otk/contract";
import type { TerminalEvidence } from "./terminal-evidence.ts";

type WorkItem = NonNullable<WorkEvidenceFact["items"]>[number];
type NativeWorkEvidence = Omit<WorkEvidenceFact, "items"> & {
  items?: readonly (Omit<WorkItem, "kind"> & {
    kind: "shell" | "execution";
  })[];
};
type NativeDelivery =
  & Omit<NonNullable<ActivityFact["delivered"]>, "parentID">
  & {
    parentID: string;
  };

interface NativeActivity extends TerminalEvidence {
  completion?: {
    pending: readonly string[];
    continuation?: readonly string[];
    confirmed?: number;
  };
  delivered?: NativeDelivery;
  work?: NativeWorkEvidence;
}

/** A native metadata acquisition. No instance or hierarchy projection lives here. */
export interface NativeMetadata {
  id: string;
  taskCreateMarker?: SessionFact["creationKey"];
  parentID?: string;
  directory: string;
  projectID: string;
  checkoutRoot?: SessionFact["checkoutRoot"];
  title: string;
  agent?: SessionFact["agent"];
  timeCreated: number;
  timeUpdated: number;
  archived: boolean;
  activity?: NativeActivity;
  status: "idle" | "busy" | "retry";
  activityAuthority?: Extract<
    SessionFact["activityAuthority"],
    "current" | "stale" | "unknown"
  >;
  retry?: SessionFact["retry"];
  attention: {
    permissions: number;
    questions: number;
    childPermissions: number;
    childQuestions: number;
    error?: SessionFact["error"];
    errorState?: SessionFact["failure"];
  };
}
