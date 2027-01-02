// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Selection,
  TranscriptReply,
  TurnActivityProjection,
  WorkShown,
} from "@otk/client";
import type { WorkRuns } from "../components/work-log.ts";

export interface WorkRead {
  target: Selection;
  scope: string;
  turns: readonly string[];
  shown: WorkShown;
  visible: boolean;
  reply?: TranscriptReply;
  turnActivity?: TurnActivityProjection;
  runs?: WorkRuns;
  title: string;
  mountKey?: object;
}

export interface WorkSessionActions {
  runs(session: Selection, turn: string): WorkRuns | undefined;
  sliceRuns?(
    session: Selection,
    turn: string,
    segments: TranscriptReply["segments"],
    isTailSlice?: boolean,
  ): WorkRuns | undefined;
  shows(session: Selection, turn: string): boolean;
}
