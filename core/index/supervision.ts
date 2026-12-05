// SPDX-License-Identifier: LGPL-3.0-only
import {
  type IndexMetadata,
  sessionTransition,
  type Supervision,
} from "@otk/protocol";

/** WP11's run-correlated parent receipt, independently of human acknowledgement. */
function deliveredTerminal(entry: IndexMetadata, terminal: number): boolean {
  const receipt = entry.activity?.delivered;
  return !!receipt && receipt.parentID === entry.parentID &&
    terminal === entry.activity?.terminal &&
    receipt.receipt.length > 0 &&
    Number.isSafeInteger(receipt.terminal) && receipt.terminal > 0 &&
    receipt.terminal === terminal &&
    (receipt.runID || entry.activity?.runID
      ? !!receipt.runID && receipt.runID === entry.activity?.runID
      : true);
}
/** Fresh positive evidence as the interpreter counts it; absence is zero. */
export interface SessionInputs {
  work: boolean;
  continuation?: boolean;
  /** Own pending permissions left after the approval policy. */
  permissions: readonly string[];
  /** Own pending questions and forms. */
  questions: number;
}

/** The sole server-side interpreter of adapter evidence and OTK acknowledgements.
 * Population/digest freshness is intentionally not an activity input. */
export class SessionSupervision {
  constructor(readonly instance: (id: string) => string = () => "") {}
  #fresh(entry: IndexMetadata): boolean {
    return !this.#stale.has(this.instance(entry.id)) &&
      entry.activityAuthority !== "stale";
  }
  /** A first publication or replay is not an occurrence. Compare the native
   * evidence only for an already known identity and borrow the current verdict. */
  newAttention(
    entry: IndexMetadata,
    previous: IndexMetadata,
    verdict: Supervision,
  ): boolean {
    if (entry.deleted || !this.#fresh(entry)) {
      return false;
    }
    const before = previous.activity, after = entry.activity;
    const newKey = (kind: "work" | "inputs") =>
      !!after?.[kind]?.fresh &&
      after[kind].keys.some((id) => !before?.[kind]?.keys.includes(id));
    return verdict.state === "working" && newKey("work") ||
      verdict.state === "needsYou" && newKey("inputs") ||
      this.inputs(entry).permissions.some((id) =>
        !before?.permissions?.keys.includes(id)
      ) ||
      !!verdict.settlement?.live && verdict.settlement.unseen &&
        verdict.settlement.id > (before?.terminal ?? 0);
  }
  #stale = new Set<string>();
  #permissions?: (id: string, keys: readonly string[]) => readonly string[];
  freshness(fresh: boolean, instance = ""): void {
    if (fresh) this.#stale.delete(instance);
    else this.#stale.add(instance);
  }
  permissions(
    lookup: (id: string, keys: readonly string[]) => readonly string[],
  ): void {
    this.#permissions = lookup;
  }
  session(
    entry: IndexMetadata,
    acknowledged: number,
    retainedTerminal = 0,
    inputs = this.inputs(entry),
    operation?: "working" | "blocked",
    opened = false,
  ): Supervision & ReturnType<typeof sessionTransition> & {
    nativeActive: boolean;
  } {
    const evidence = entry.activity;
    const terminal = Math.max(retainedTerminal, evidence?.terminal ?? 0);
    const outcome = terminal === evidence?.terminal
      ? evidence.outcome
      : undefined;
    const detail = terminal === evidence?.terminal
      ? {
        ...(evidence.terminalOrigin
          ? { terminalOrigin: evidence.terminalOrigin }
          : {}),
        ...(evidence.terminalFailure
          ? { terminalFailure: evidence.terminalFailure }
          : {}),
      }
      : {};
    // D81: the same exact receipt covers success and failure, without replacing
    // the outcome or creating a human acknowledgement.
    const unseen = terminal > acknowledged &&
      !deliveredTerminal(entry, terminal);
    return {
      ...sessionTransition({
        ...inputs,
        permissions: inputs.permissions.length,
        deleted: !!entry.deleted,
        archived: entry.archived,
        fresh: this.#fresh(entry),
        helper: !!entry.parentID,
        opened,
        operation,
        terminal,
        outcome,
        unseen,
        confirmed: evidence?.completion?.confirmed,
      }),
      // Durable checkout policy tracks native activity, not received OTK
      // operations that temporarily color the same entity.
      nativeActive: !entry.deleted &&
        (inputs.work || inputs.permissions.length > 0 || inputs.questions > 0),
      terminal,
      ...detail,
      ...(outcome ? { outcome } : {}),
    };
  }
  inputs(entry: IndexMetadata): SessionInputs {
    const evidence = entry.activity;
    if (!this.#fresh(entry)) {
      return { work: false, permissions: [], questions: 0 };
    }
    const keys = evidence?.permissions?.fresh ? evidence.permissions.keys : [];
    const selected = keys.length && this.#permissions
      ? new Set(this.#permissions(entry.id, keys))
      : undefined;
    const permissions = selected ? keys.filter((id) => selected.has(id)) : keys;
    const continuation = !!evidence?.completion?.continuation?.length;
    return {
      work: continuation ||
        !!(evidence?.work?.fresh && evidence.work.keys.length),
      ...(continuation ? { continuation } : {}),
      permissions,
      questions: evidence?.inputs?.fresh ? evidence.inputs.keys.length : 0,
    };
  }
}
