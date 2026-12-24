// SPDX-License-Identifier: LGPL-3.0-only
/** What one native durable session event does to the digested transcript.
 * Built from the opencode v2.5.1 durable session event definitions. Any other
 * type or version is unknown and forces a full rewind. */
export type TranscriptEventEffect =
  /** Nothing in `session_message` changes. */
  | { kind: "none" }
  /** These existing (or newly created) messages change. */
  | { kind: "ids"; ids: string[] }
  /** A new message is inserted at the event's own sequence. */
  | { kind: "insert" }
  /** The newest message of this type before the event changes. */
  | { kind: "latest"; type: "assistant" | "compaction" | "shell" }
  /** Every message from `to` onward is removed. */
  | { kind: "revert"; to: string }
  | { kind: "rewind" };

/** A contiguous range of one session's native durable event sequence. */
export interface SequenceCoverage {
  from: number;
  through: number;
}

const byAssistant = (data: Record<string, unknown>) =>
  typeof data.assistantMessageID === "string"
    ? { kind: "ids" as const, ids: [data.assistantMessageID] }
    : { kind: "rewind" as const };

type Rule = (data: Record<string, unknown>) => TranscriptEventEffect;
const none: Rule = () => ({ kind: "none" });
const insert: Rule = () => ({ kind: "insert" });
const latest = (type: "assistant" | "compaction" | "shell"): Rule => () => ({
  kind: "latest",
  type,
});

/** Durable v2.5.1 event name -> [version, effect]. */
const rules: Record<string, readonly [number, Rule]> = {
  "session.created": [1, none],
  "session.agent.selected": [1, insert],
  "session.model.selected": [1, insert],
  "session.moved": [1, insert],
  "session.renamed": [1, none],
  "session.metadata.updated": [1, none],
  "session.permissions": [1, none],
  "session.viewed": [1, none],
  "session.archived": [1, none],
  "session.unarchived": [1, none],
  "session.usage.recorded": [1, none],
  "session.message.content.updated": [
    1,
    (data) =>
      typeof data.messageID === "string"
        ? { kind: "ids", ids: [data.messageID] }
        : { kind: "rewind" },
  ],
  "session.inbox.delivered": [1, insert],
  "session.inbox.enqueued": [1, none],
  "session.inbox.cancelled": [1, none],
  "session.inbox.delivery.changed": [1, none],
  "session.execution.started": [1, none],
  "session.execution.succeeded": [1, latest("assistant")],
  "session.execution.failed": [1, latest("assistant")],
  "session.execution.interrupted": [1, latest("assistant")],
  "session.instructions.updated": [2, insert],
  "session.synthetic": [1, insert],
  "session.skill.activated": [1, insert],
  "session.shell.started": [1, insert],
  "session.shell.ended": [1, latest("shell")],
  "session.step.started": [1, byAssistant],
  "session.step.first-token": [1, byAssistant],
  "session.step.streamed": [1, byAssistant],
  "session.step.ended": [1, byAssistant],
  "session.step.failed": [1, byAssistant],
  "session.text.started": [1, byAssistant],
  "session.text.ended": [1, byAssistant],
  "session.reasoning.started": [1, byAssistant],
  "session.reasoning.ended": [1, byAssistant],
  "session.tool.input.started": [1, byAssistant],
  "session.tool.input.ended": [1, byAssistant],
  "session.tool.called": [1, byAssistant],
  "session.tool.durable": [1, byAssistant],
  "session.tool.success": [2, byAssistant],
  "session.tool.failed": [2, byAssistant],
  "session.retry.scheduled": [1, byAssistant],
  "session.compaction.started": [1, insert],
  "session.compaction.ended": [1, latest("compaction")],
  "session.compaction.failed": [1, latest("compaction")],
  "session.revert.staged": [1, none],
  "session.revert.cleared": [1, none],
  "session.revert.committed": [
    1,
    (data) =>
      typeof data.to === "string"
        ? { kind: "revert", to: data.to }
        : { kind: "rewind" },
  ],
  // session.forked.2 and session.deleted.2 stay unmapped: full rewind.
};

/** Map a stored (`name.version`) or live (`name`) event type and its data. */
export function transcriptEventEffect(
  type: string,
  data: unknown,
): TranscriptEventEffect {
  const stored = /^(.*)\.(\d+)$/.exec(type);
  const name = stored && !(type in rules) ? stored[1] : type;
  const rule = Object.hasOwn(rules, name) ? rules[name] : undefined;
  if (!rule || (stored && name !== type && Number(stored[2]) !== rule[0])) {
    return { kind: "rewind" };
  }
  const record = data && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {};
  return rule[1](record);
}

/** A live event joins sequence coverage only when the digest can reproduce
 * its effect: no change, an inserted tail row, the open assistant, or a
 * message key the adapter already reported for this event. */
export function liveSequenceCoverable(
  effect: TranscriptEventEffect,
  reported: string | undefined,
): boolean {
  switch (effect.kind) {
    case "none":
    case "insert":
      return true;
    case "ids":
      return reported !== undefined && effect.ids.includes(reported);
    case "latest":
      return effect.type === "assistant" || reported !== undefined;
    default:
      return false;
  }
}

/** The durable scan cursor domain. With native sequences it is the database
 * identity alone; without them every connection is a new domain. */
export function scanSource(
  native: { identity: string; eventSequences: boolean },
  connection: number,
): string {
  return native.eventSequences
    ? `sql:${native.identity}`
    : `sql:${native.identity}:connection:${connection}`;
}

/** Legacy `sql:<identity>:<pid>:connection:<n>` rows join the identity domain. */
export function sameScanDomain(
  stored: string | null | undefined,
  source: string,
): boolean {
  if (!stored) return false;
  if (stored === source) return true;
  return /^sql:/.test(source) && !source.includes(":connection:") &&
    stored.startsWith(`${source}:`) && stored.includes(":connection:");
}

/** Only identity-scoped SQL scans carry marks a reconcile can trust. */
export function reconcilableDomain(source: string | null | undefined): boolean {
  return !!source?.startsWith("sql:") && !source.includes(":connection:");
}

/** Whether a complete scan still describes the native session. */
export function scanUpToDate(
  scan: { source: string | null; event_seq: number | null },
  current: { source?: string; connection: number; nativeSeq?: number },
): boolean {
  if (!scan.source?.startsWith("sql:")) {
    return !!scan.source?.endsWith(`:connection:${current.connection}`);
  }
  if (!current.source || !sameScanDomain(scan.source, current.source)) {
    return false;
  }
  if (current.source.includes(":connection:")) return true;
  return scan.event_seq !== null && current.nativeSeq === scan.event_seq;
}

/** The sequence a finished keyed job may certify: only coverage that starts
 * at or below the stored mark's successor and reaches past it. */
export function coverageAdvance(
  eventSeq: number | null,
  coverage: SequenceCoverage | undefined,
): number | undefined {
  if (eventSeq === null || !coverage) return;
  if (coverage.from <= eventSeq + 1 && coverage.through > eventSeq) {
    return coverage.through;
  }
}

/** How an exhausted scan in its domain catches up with the native session. */
export function reconcileRoute(
  eventSeq: number | null,
  nativeSeq: number,
): "rewind" | "events" | "head" {
  if (eventSeq === null || nativeSeq < eventSeq) return "rewind";
  return nativeSeq > eventSeq ? "events" : "head";
}

export interface EventTailEffects {
  ids: string[];
  /** The open assistant changed: re-read the digest's incomplete replies. */
  assistant: boolean;
  reverts: string[];
}

/** Fold one contiguous event page (`after` exclusive through `through`).
 * A gap, a missing row, an unmapped event or a latest-of-type effect the
 * digest cannot key (compaction, shell) means rewind (undefined). */
export function foldEventTail(
  events: readonly { seq: number; type: string; data: unknown }[],
  after: number,
  through: number,
): EventTailEffects | undefined {
  if (events.length !== through - after) return;
  const ids = new Set<string>(), reverts: string[] = [];
  let assistant = false;
  for (const [index, event] of events.entries()) {
    if (event.seq !== after + index + 1) return;
    const effect = transcriptEventEffect(event.type, event.data);
    if (effect.kind === "rewind") return;
    if (effect.kind === "latest") {
      if (effect.type !== "assistant") return;
      assistant = true;
    }
    if (effect.kind === "ids") { for (const id of effect.ids) ids.add(id); }
    if (effect.kind === "revert") reverts.push(effect.to);
  }
  return { ids: [...ids], assistant, reverts };
}
