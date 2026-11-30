// SPDX-License-Identifier: LGPL-3.0-only
import type { Selection, TranscriptReply, WorkShown } from "@otk/client";
import type { WorkRuns } from "../components/work-log.ts";

export interface WorkRead {
  target: Selection;
  scope: string;
  turns: readonly string[];
  shown: WorkShown;
  visible: boolean;
  reply?: TranscriptReply;
  runs?: WorkRuns;
  title: string;
  mountKey?: object;
}

export interface WorkSessionActions {
  runs(session: Selection, turn: string): WorkRuns | undefined;
  shows(session: Selection, turn: string): boolean;
}
