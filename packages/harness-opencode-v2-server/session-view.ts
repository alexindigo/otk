// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PromptHistoryFact,
  PublicFailureFact,
  RevertFact,
  SessionFact,
} from "@otk/contract";
import type { AppliedSelection } from "./selection-plan.ts";
import type { PromptPart } from "./submission-facts.ts";

type RevertPrompt = Pick<PromptHistoryFact, "input" | "time"> & {
  mode: "normal" | "shell";
  parts: PromptPart[];
};

type NativeRevert = Omit<RevertFact, "boundaryID" | "prompt"> & {
  boundaryID: string;
  prompt?: RevertPrompt;
};

/** The exact session acquired from native HTTP and bounded optional reads. */
export interface NativeSessionView
  extends Pick<SessionFact, "error" | "revertCommitted"> {
  id: string;
  parentID?: string;
  directory: string;
  projectID: string;
  title: string;
  time: { created: number; updated: number };
  archived: boolean;
  selection?: AppliedSelection;
  revert?: NativeRevert;
  errorState?: SessionFact["failure"];
  notices?: PublicFailureFact[];
}
