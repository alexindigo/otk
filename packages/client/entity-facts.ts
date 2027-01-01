// SPDX-License-Identifier: LGPL-3.0-only
import type {
  IndexEntry,
  ModelRef,
  OutcomeTime,
  ToolCall,
  TurnTiming,
} from "@otk/protocol";
import { derivedValue, entityKey, TurnTimingAccumulator } from "@otk/protocol";
import { dependencyLabel, type EntityStateStore } from "./entity-state.ts";
import {
  normalizedReplyAgent,
  timingExplanation,
} from "./message-presentation.ts";

export interface EntityIdentity {
  sessionID?: string;
  turnID?: string;
  timing?: TurnTiming;
  outcomeTime?: OutcomeTime;
  model?: ModelRef;
  tool?: ToolCall;
}
export type EntityFact = {
  final: boolean;
  active: boolean;
} & ({ known: true; value: number } | { known: false; value?: never });
export interface EntityFacts {
  session: {
    id?: string;
    title?: string;
    agent?: string;
    entities?: EntityStateStore;
  };
  model?: ModelRef;
  reply?: {
    id: string;
    working: EntityFact;
    completed: EntityFact;
    explanation?: string;
  };
  tool?: { id: string; working: EntityFact; completed: EntityFact };
}
export interface EntityFactSources {
  session(id: string): { title?: string; agent?: string };
  /** Borrow the serving replica; cards never manufacture a second state. */
  entities?: EntityStateStore;
}

/** Blank or whitespace labels never render an empty entity pill. */
export function entityPillLabel(label?: string): string | undefined {
  const value = label?.trim();
  return value ? value : undefined;
}

/** The metadata owner supplies identity; older native sessions can have an
 * agent on their latest reply even when the session predates that field. */
export function sessionFactMetadata(
  entry?: Pick<IndexEntry, "title" | "agent" | "digest">,
): Pick<EntityFacts["session"], "title" | "agent"> {
  return {
    title: entry?.title,
    agent: normalizedReplyAgent(entry?.agent) ??
      normalizedReplyAgent(derivedValue(entry?.digest.last)?.agent),
  };
}

export const OPEN_HELPER = "Open helper";

export function helperOpenLabel(title?: string): string {
  return `${OPEN_HELPER} session${title ? `: ${title}` : ""}`;
}

/** Session now is own-session evidence, not a historical result or an
 * attention lamp: acknowledging a delivered error does not make it idle. */
export function helperPreview(session: EntityFacts["session"]): {
  title: string | undefined;
  agent: string;
  label: string;
  status: string;
} {
  const { id, title, agent, entities } = session;
  const current = id && entities && !entities.isStale
    ? entities.get(entityKey("session", id))
    : undefined;
  const status = !current
    ? "Not loaded yet"
    : current.state === "blocked" && current.cause !== "failure" &&
        current.cause !== "failedHelper"
    ? "Needs you"
    : current.evidence?.work || current.state === "working"
    ? "Running"
    : current.outcome === "failed"
    ? "Failed"
    : current.state === "dependencies"
    ? dependencyLabel(current.dependencies, current.unsentDrafts, false)
    : "Idle";
  return {
    title,
    agent: agent ?? "Not loaded yet",
    label: helperOpenLabel(title),
    status,
  };
}
/** Scope is explicit. Missing turn/tool evidence cannot borrow a session clock. */
export function entityFacts(
  identity: EntityIdentity,
  sources?: EntityFactSources,
): EntityFacts {
  const fact = (
    value: number | undefined,
    final = false,
    active = false,
  ): EntityFact =>
    value === undefined
      ? { known: false, final, active }
      : { known: true, value, final, active };
  const timing = identity.timing;
  const final = timing?.state === "known" ||
    timing?.state === "unknown" && timing.terminal;
  const active = timing?.state === "active";
  const tool = identity.tool;
  const toolFinal = !!tool &&
    (tool.status === "completed" || tool.status === "error" ||
      tool.status === "denied");
  return {
    session: {
      id: identity.sessionID,
      entities: sources?.entities,
      ...(identity.sessionID ? sources?.session(identity.sessionID) : {}),
    },
    model: identity.model,
    ...(identity.turnID
      ? {
        reply: {
          id: identity.turnID,
          working: fact(
            timing && timing.state !== "unknown" ? timing.workingMs : undefined,
            final,
            active,
          ),
          completed: fact(
            identity.outcomeTime?.state === "known"
              ? identity.outcomeTime.at
              : undefined,
            identity.outcomeTime !== undefined,
            !identity.outcomeTime && active,
          ),
          explanation: timingExplanation(timing),
        },
      }
      : {}),
    ...(tool
      ? {
        tool: {
          id: tool.callID,
          working: fact(
            toolFinal ? TurnTimingAccumulator.segment([tool.time]) : undefined,
            toolFinal,
            tool.status === "running",
          ),
          completed: fact(
            toolFinal ? tool.time.end : undefined,
            toolFinal,
            tool.status === "running",
          ),
        },
      }
      : {}),
  };
}
