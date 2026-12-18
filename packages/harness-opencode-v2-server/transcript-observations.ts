// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReplyRangeFact,
  SessionFact,
  SessionFailureFact,
  TranscriptReport,
} from "@otk/contract";
import type { AgentColor } from "./catalog-facts.ts";
import type { Derived, HelperSummary } from "./native-derived.ts";
import type {
  LatestPrompt,
  Message,
  NativePart,
} from "./native-transcript-content.ts";
import type { UsageSummary } from "./native-usage.ts";
import type { questionTurnBoundaries } from "./question-turns.ts";
import type { AppliedSelection } from "./selection-plan.ts";
import type { NativeSessionView } from "./session-view.ts";

export type RevertCommit = NonNullable<SessionFact["revertCommitted"]>;
type State = NonNullable<TranscriptReport["state"]>;
export type TranscriptObservation =
  | { op: "message.upsert"; message: Message; restart?: boolean }
  | { op: "message.remove"; messageID: string }
  | {
    op: "part.upsert";
    messageID: string;
    part: NativePart;
    lastOutput?: number;
  }
  | { op: "part.remove"; messageID: string; partID: string }
  | { op: "session.selection"; selection: AppliedSelection }
  | ({ op: "session.revert.committed" } & RevertCommit)
  | { op: "todo.set"; items: NonNullable<State["todos"]> }
  | { op: "diff.set"; files: NonNullable<State["diff"]> };

/** Additional observations are only used by the direct replay fixtures. */
export type FixtureObservation =
  | TranscriptObservation
  | { op: "agent.colors"; colors: Record<string, AgentColor> }
  | { op: "session.error"; error?: string; errorState?: SessionFailureFact }
  | { op: "stream.reconcile" }
  | {
    op: "stream.recovery";
    messageID: string;
    partID: string;
    generation: number;
    state: "recovering" | "ready" | "unavailable";
  }
  | {
    op: "task.progress";
    messageID: string;
    partID: string;
    childSessionID: string;
    summary: HelperSummary;
  };

export type ReplayObservation = FixtureObservation | {
  // Replay-only operations pass through the fixture. Native acquisition
  // never inspects their presentation payload.
  op: "part.blocks" | "message.clock";
};
export interface FixtureClock {
  epoch: string;
  seq: number;
}
export interface FixtureVersion {
  generation: number;
  revision: number;
}
export interface FixtureInvalidation {
  version: FixtureVersion;
  sessionID?: string;
}
export interface ClockedObservation {
  clock: FixtureClock;
  event: ReplayObservation;
}

export interface FixturePage {
  sessionID: string;
  revisions?: Record<string, number>;
  version: FixtureVersion;
  clock: FixtureClock;
  from: FixtureClock;
  session: NativeSessionView;
  items: Message[];
  older: string | null;
  prompt?: LatestPrompt;
  catchup: ClockedObservation[];
  turns: Record<
    string,
    { summary?: Derived<UsageSummary>; boundary: ReplyRangeFact }
  >;
  questionTurns?: Readonly<ReturnType<typeof questionTurnBoundaries>>;
  helpers: Record<string, HelperSummary>;
  recovering: {
    messageID: string;
    partID: string;
    generation: number;
    state?: "recovering" | "unavailable";
  }[];
}
