// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  SessionFailureFact,
  SessionID,
  TerminalEvidenceFact,
} from "@otk/contract";
import type { TurnStatus, TurnView } from "./messages.ts";

export type Terminal = {
  at: number;
  runID: string;
  status: Exclude<TurnStatus, "inProgress">;
  live: boolean;
};

const outcomes = {
  completed: { activity: "idle", terminal: "succeeded" },
  interrupted: { activity: "aborted", terminal: "interrupted" },
  failed: { activity: "error", terminal: "failed" },
} as const;

export function terminalFact(
  { at, runID, status, live }: Terminal,
): TerminalEvidenceFact {
  return {
    terminal: at,
    runID,
    outcome: outcomes[status].terminal,
    origin: live ? "live" : "historical",
    ...(live && { observedLive: true }),
  };
}

export function busyFact(
  session: SessionID,
  title: string,
  turn: { id: string; startedAt?: number },
  reply?: string,
): ActivityFact {
  return {
    session,
    state: "busy",
    ...(reply && { reply }),
    work: {
      keys: [turn.id],
      fresh: true,
      items: [{
        id: turn.id,
        kind: "execution",
        label: "Execution",
        title,
        startedAt: turn.startedAt,
      }],
    },
  };
}

export function endedFact(
  session: SessionID,
  terminal: Terminal,
  reply?: string,
  cause?: string,
): ActivityFact {
  return {
    session,
    state: "ended",
    outcome: outcomes[terminal.status].activity,
    at: terminal.at,
    ...(reply && { reply }),
    ...(cause && { cause }),
    work: { keys: [], fresh: true, items: [] },
    terminal: terminalFact(terminal),
  };
}

export function idleFact(
  session: SessionID,
  terminal?: Terminal,
): ActivityFact {
  return {
    session,
    state: "idle",
    work: { keys: [], fresh: true, items: [] },
    ...(terminal && { terminal: terminalFact(terminal) }),
  };
}

/** What a turn read from history proves about how it ended. */
export function historicalTerminal(turn?: TurnView): Terminal | undefined {
  if (!turn || turn.status === "inProgress") return;
  const at = Math.max(
    turn.completedAt ?? turn.startedAt ?? 0,
    ...turn.items.map((item) => item.completedAt ?? item.startedAt ?? 0),
  );
  return { at, runID: turn.id, status: turn.status, live: false };
}

/** Failure state of a session; an empty list withdraws an earlier failure. */
export function failureFact(
  revision: number,
  message?: string,
): SessionFailureFact {
  return {
    revision,
    observations: message === undefined ? [] : [{
      id: `codex:failure:${revision}`,
      source: "event",
      kind: "native",
      message,
    }],
  };
}
