// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Note } from "./notifications.ts";

/** One owner's live cause at one target. The owner's note says what failed;
 * the Center decides how many notices that becomes. */
export interface NoticeContribution {
  /** The affected target: a session key, a directory, or the sidecar. */
  target: string;
  /** What the person calls the target, for the affected list. */
  label?: string;
  /** The owner's revision of this cause. A dismissal is stored against it. */
  revision: string;
  note: Note;
  /** The owner already holds a dismissal of this revision. */
  acknowledged?: boolean;
  /** Store a dismissal on the cause owner. Without one, the dismissal lasts
   * as long as this document: the cause cannot outlive it. */
  acknowledge?(): void;
  /** The owner's reason for this cause, agreeing with how many targets one
   * notice is about. Without it the owner's own reason is kept. */
  reason?(count: number): string;
  /** Revisions this target has raised; kept by the Center. */
  occurrences?: number;
}

/** The one owner of what is announced (plan decision 3). A notice exists only
 * while a cause exists in an owner; every contribution of one cause is one
 * notice listing its targets; dismissal is an acknowledgement on the cause. */
export interface NoticeCenter {
  /** Raise or update `cause` at `contribution.target`; returns its retirement. */
  raise(cause: string, contribution: NoticeContribution): () => void;
  retire(cause: string, target: string): void;
  /** The person dismissed the notice: acknowledge every revision it showed. */
  dismiss(cause: string): void;
  notice(cause: string): Note | undefined;
  /** Revise every contribution (a newer location, a removed sidecar):
   * return it changed, unchanged, or undefined to retire it. */
  update(
    revise: (
      contribution: NoticeContribution,
    ) => NoticeContribution | undefined,
  ): void;
}

export const NOTICE_DISMISS = "notice.dismiss";

/** Target labels shown before "and N more". */
const LISTED = 3;

/** The sentence naming the targets one cause affects. Unnamed targets are
 * counted, never shown by their IDs; with no name at all the card's place
 * ("N sessions") already says it (addendum 2). */
export function affectedTargets(
  labels: readonly (string | undefined)[],
): string | undefined {
  const named = labels.filter((label): label is string => !!label?.trim())
    .slice(0, LISTED);
  const rest = labels.length - named.length;
  if (!named.length) return;
  return `Affects ${labels.length} sessions: ${named.join(", ")}${
    rest > 0 ? ` and ${rest} more` : ""
  }.`;
}

/** The one notice for a cause: its newest note, widened to every target the
 * person has not dismissed. Undefined once nothing is left to say. */
/** The failure count a card shows: only repeats beyond one per target add
 * information, since the card's place already counts its targets. */
export function repeatCount(occurrences: readonly number[]): number {
  const total = occurrences.reduce((sum, count) => sum + count, 0);
  return total > occurrences.length ? total : 1;
}

/** Diagnostic IDs listed before "and N more". */
const DIAGNOSED = 10;

/** Each target's diagnostic ID, for Details: facts the card does not show. */
export function targetDiagnostics(
  contributions: readonly NoticeContribution[],
): string | undefined {
  const lines = contributions.flatMap((contribution) => {
    const id = diagnosticOf(contribution.note);
    return id
      ? [
        `${
          contribution.label?.trim() || targetName(contribution.target)
        }: ${id}`,
      ]
      : [];
  });
  if (!lines.length) return;
  const rest = lines.length - DIAGNOSED;
  return `Diagnostic IDs: ${lines.slice(0, DIAGNOSED).join("; ")}${
    rest > 0 ? `; and ${rest} more` : ""
  }.`;
}

function diagnosticOf(note: Note): string | undefined {
  const detail = note.detail as
    | { kind?: string; value?: { value?: { diagnosticID?: string } } }
    | undefined;
  const id = detail?.kind === "failure"
    ? detail.value?.value?.diagnosticID
    : undefined;
  return id && id !== "validation" ? id : undefined;
}

/** A target key's own name: its session or directory, never JSON. */
function targetName(target: string): string {
  try {
    const parts = parseJson(target) as unknown;
    if (Array.isArray(parts)) {
      const name = parts.filter((part) => typeof part === "string" && part)
        .at(-1);
      if (name) return name;
    }
  } catch { /* A plain target key is already its name. */ }
  return target;
}

/** The one notice for a cause: its newest note, widened to every target the
 * person has not dismissed. Undefined once nothing is left to say. */
export function aggregateNotice(
  cause: string,
  contributions: readonly NoticeContribution[],
): Note | undefined {
  const shown = contributions.filter(({ acknowledged }) => !acknowledged);
  const newest = shown.at(-1);
  if (!newest) return;
  const base = newest.note;
  const dismissalKey = shown.map(({ target, revision }) =>
    `${target}@${revision}`
  ).join("|");
  const dismissAction = {
    label: "Dismiss notification",
    command: NOTICE_DISMISS,
    args: cause,
  };
  const detail = base.detail as
    | { kind: "failure"; value: Record<string, unknown> }
    | undefined;
  const count = repeatCount(shown.map(({ occurrences }) => occurrences ?? 1));
  if (shown.length === 1) {
    return {
      ...base,
      id: `notice/${cause}`,
      dismissalKey,
      dismissAction,
      ...(detail?.kind === "failure"
        ? { detail: { ...detail, value: { ...detail.value, count } } }
        : {}),
    };
  }
  const labels = shown.map(({ label }) => label);
  const reason = newest.reason?.(shown.length);
  const affected = affectedTargets(labels);
  return {
    ...base,
    id: `notice/${cause}`,
    dismissalKey,
    dismissAction,
    // Several targets: no single session to locate or open.
    sessionRef: undefined,
    location: undefined,
    operation: base.operation &&
      { sidecarId: base.operation.sidecarId },
    body: [reason ?? base.body, affected].filter(Boolean).join(" "),
    actions: base.actions.filter((action) => action.command !== "session.open"),
    // The shared template reads the failure detail: its place is the set of
    // sessions, its reason names them, and Details lists each diagnostic.
    ...(detail?.kind === "failure"
      ? {
        detail: {
          ...detail,
          value: {
            ...detail.value,
            count,
            target: { label: `${shown.length} sessions` },
            reason: [reason ?? detail.value.reason, affected]
              .filter(Boolean).join(" "),
            details: targetDiagnostics(shown),
          },
        },
      }
      : {}),
  };
}

export function createNoticeCenter(o: {
  /** The single delivery adapter: publish, replace or retract `notice/cause`. */
  deliver(cause: string, note: Note | undefined): void;
}): NoticeCenter {
  const causes = new Map<string, Map<string, NoticeContribution>>();
  const publish = (cause: string) => {
    const contributions = causes.get(cause);
    if (contributions && !contributions.size) causes.delete(cause);
    o.deliver(
      cause,
      aggregateNotice(cause, [...contributions?.values() ?? []]),
    );
  };
  const center: NoticeCenter = {
    raise(cause, contribution) {
      let contributions = causes.get(cause);
      if (!contributions) causes.set(cause, contributions = new Map());
      const previous = contributions.get(contribution.target);
      // A dismissal holds for its revision; the same revision raised again
      // (a retry, another publisher) stays dismissed.
      const same = previous?.revision === contribution.revision;
      const acknowledged = contribution.acknowledged ||
        same && previous!.acknowledged;
      // A new revision at this target is another failure; the same one is not.
      const occurrences = same
        ? previous!.occurrences ?? 1
        : (previous?.occurrences ?? 0) + 1;
      contributions.delete(contribution.target);
      const current = { ...contribution, acknowledged, occurrences };
      contributions.set(contribution.target, current);
      publish(cause);
      return () => {
        if (causes.get(cause)?.get(contribution.target) !== current) return;
        center.retire(cause, contribution.target);
      };
    },
    retire(cause, target) {
      if (!causes.get(cause)?.delete(target)) return;
      publish(cause);
    },
    dismiss(cause) {
      const contributions = causes.get(cause);
      if (!contributions) return;
      for (const contribution of contributions.values()) {
        if (contribution.acknowledged) continue;
        contribution.acknowledged = true;
        contribution.acknowledge?.();
      }
      publish(cause);
    },
    notice: (cause) =>
      aggregateNotice(cause, [...causes.get(cause)?.values() ?? []]),
    update(revise) {
      for (const [cause, contributions] of [...causes]) {
        let changed = false;
        for (const [target, contribution] of [...contributions]) {
          const next = revise(contribution);
          if (next === contribution) continue;
          changed = true;
          if (next) contributions.set(target, next);
          else contributions.delete(target);
        }
        if (changed) publish(cause);
      }
    },
  };
  return center;
}
