// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  SessionFailureFact,
  SessionID,
} from "@otk/contract";

export interface Terminal {
  at: number;
  runID: string;
  outcome: "succeeded" | "failed" | "interrupted";
}

export interface Task {
  id: string;
  kind: "shell" | "execution";
  title: string;
  startedAt?: number;
  /** The tool call that started it. */
  call?: string;
  /** The subagent, when the task is one. */
  agent?: string;
}

/** A turn makes a session busy. Background tasks go on without one, and are
 * listed as its work either way. */
export function activityFact(
  session: SessionID,
  { run, tasks = [], terminal, cause, retry }: {
    run?: { id: string; at: number };
    tasks?: readonly Task[];
    terminal?: Terminal;
    cause?: string;
    retry?: { attempt: number; cause: string };
  },
): ActivityFact {
  const items = [
    ...(run
      ? [{
        id: run.id,
        kind: "execution",
        label: "Turn",
        title: "Working",
        startedAt: run.at,
      }]
      : []),
    ...tasks.map(({ id, kind, title, startedAt }) => ({
      id,
      kind,
      label: kind === "shell" ? "Command" : "Agent",
      title,
      startedAt,
    })),
  ];
  return {
    session,
    state: run ? retry ? "retrying" : "busy" : terminal ? "ended" : "idle",
    ...(run && retry && { attempt: retry.attempt, cause: retry.cause }),
    work: { keys: items.map(({ id }) => id), fresh: true, items },
    ...(!run && terminal && {
      at: terminal.at,
      outcome: terminal.outcome === "failed"
        ? "error"
        : terminal.outcome === "interrupted"
        ? "aborted"
        : "idle",
      ...(cause !== undefined && { cause }),
      terminal: {
        terminal: terminal.at,
        runID: terminal.runID,
        outcome: terminal.outcome,
        origin: "live",
        observedLive: true,
      },
    }),
  };
}

export function failureFact(
  revision: number,
  message?: string,
  kind = "native",
): SessionFailureFact {
  return {
    revision,
    observations: message === undefined
      ? []
      : [{ id: `claude:failure:${revision}`, source: "event", message, kind }],
  };
}
