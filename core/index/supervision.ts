// SPDX-License-Identifier: LGPL-3.0-only
import {
  type EvidenceInventory,
  type IndexMetadata,
  sessionTransition,
  type Supervision,
  type SupervisionEvidence,
} from "@otk/protocol";
import type { PersistedDeliveryReceipt } from "@otk/store";

type TerminalProjection = Pick<
  SupervisionEvidence,
  | "terminal"
  | "runID"
  | "outcome"
  | "terminalOrigin"
  | "terminalObservedLive"
  | "terminalFailure"
  | "delivered"
>;

/** A retained receipt can cover only this child terminal and its known run. */
export function matchesPersistedDelivery(
  entry: IndexMetadata,
  terminal: number,
  evidence: TerminalProjection | undefined,
  persisted: PersistedDeliveryReceipt | undefined,
): boolean {
  return !!persisted && !!entry.parentID &&
    persisted.parentID === entry.parentID &&
    persisted.terminal === terminal &&
    Number.isSafeInteger(terminal) && terminal > 0 &&
    persisted.receipt.length > 0 &&
    (!evidence?.runID || persisted.runID === evidence.runID);
}

/** Native observations must prove the exact run before a receipt is retained. */
export function provenDeliveryReceipt(
  entry: IndexMetadata,
  terminal: number,
  evidence?: TerminalProjection,
): PersistedDeliveryReceipt | undefined {
  const receipt = evidence?.delivered;
  if (
    receipt && evidence &&
    terminal === evidence.terminal &&
    (!receipt.runID || receipt.runID === evidence.runID) &&
    matchesPersistedDelivery(entry, terminal, evidence, receipt)
  ) return receipt;
}

/** WP11's run-correlated parent receipt, independently of human acknowledgement. */
function deliveredTerminal(
  entry: IndexMetadata,
  terminal: number,
  evidence?: TerminalProjection,
  persisted?: PersistedDeliveryReceipt,
): boolean {
  return !!provenDeliveryReceipt(entry, terminal, evidence) ||
    matchesPersistedDelivery(entry, terminal, evidence, persisted);
}

/** Choose the authoritative terminal token for supervision.
 * Hydrated native metadata with a positive qualifying terminal wins over a
 * stale higher retained token (e.g. pre-2.315 trailing double-idle rows);
 * unhydrated rows without native terminal evidence keep retainedTerminal. */
export function resolveSessionTerminal(
  retainedTerminal: number,
  evidence?: Pick<TerminalProjection, "terminal">,
): number {
  const nativeTerminal = evidence?.terminal ?? 0;
  return nativeTerminal > 0 ? nativeTerminal : retainedTerminal;
}

/** Native history can lower a retained token from an earlier process (including
 * generic shell exits and trailing empty idles). Live-ahead terminals remain
 * protected by the adapter/report terminal merge before reaching this boundary. */
export function shouldReconcileStalePersistedFinish(
  entry: IndexMetadata,
  retainedTerminal: number | undefined,
  delivery?: PersistedDeliveryReceipt,
): boolean {
  const evidence = entry.activity;
  const terminal = evidence?.terminal;
  if (
    entry.deleted || !terminal || !Number.isSafeInteger(terminal) ||
    terminal <= 0 || !retainedTerminal || terminal >= retainedTerminal
  ) {
    return false;
  }
  if (
    evidence.terminalOrigin === "historical" ||
    deliveredTerminal(entry, terminal, evidence, delivery)
  ) {
    return true;
  }
  return false;
}

/** Keep reconciliation at the native evidence boundary, never in Seen/opened. */
export function staleRetainedFinish(
  entry: IndexMetadata,
  retainedTerminal: number | undefined,
  delivery?: PersistedDeliveryReceipt,
): number | undefined {
  return shouldReconcileStalePersistedFinish(entry, retainedTerminal, delivery)
    ? entry.activity!.terminal
    : undefined;
}
/** Fresh positive evidence as the interpreter counts it; absence is zero. */
type NativeWorkItem = NonNullable<EvidenceInventory["items"]>[number];
export type WorkRecord =
  & (NativeWorkItem | {
    id: string;
    kind: "continuation";
    startedAt?: never;
  })
  & { state: "active" | "terminal" | "stale" };
type PtyRecord = { id: number; kind: "pty"; state: "active" };

/** Terminal evidence beats a duplicate start of the same work identity. */
export function sessionWork(records: readonly (WorkRecord | PtyRecord)[]) {
  const retired = new Set(
    records.filter((item) => item.state === "terminal")
      .map(({ kind, id }) => `${kind}:${id}`),
  );
  const items = new Map<string, WorkRecord>();
  const dependencies = new Set<number>();
  for (const record of records) {
    if (record.kind === "pty") {
      dependencies.add(record.id);
      continue;
    }
    const key = `${record.kind}:${record.id}`;
    if (record.state === "active" && !retired.has(key)) items.set(key, record);
  }
  const live = [...items.values()];
  const starts = live.flatMap(({ startedAt }) =>
    startedAt === undefined ? [] : [startedAt]
  );
  return {
    work: live.length > 0,
    items: live,
    start: starts.length ? Math.min(...starts) : undefined,
    dependencies: dependencies.size,
  };
}

function activityRecords(entry: IndexMetadata): WorkRecord[] {
  const activity = entry.activity;
  const inventory = activity?.work;
  const detailed = new Map(inventory?.items?.map((item) => [item.id, item]));
  return [
    ...(inventory?.fresh
      ? inventory.keys.map((id): WorkRecord => ({
        ...(detailed.get(id) ?? {
          id,
          kind: "execution",
          label: "Execution",
          title: entry.title,
        }),
        state: "active",
      }))
      : []),
    ...(inventory?.fresh
      ? (inventory.terminalShells ?? []).map((id): WorkRecord => ({
        id,
        kind: "shell",
        label: "Shell",
        title: entry.title,
        state: "terminal",
      }))
      : []),
    ...(activity?.completion?.continuation?.map((id): WorkRecord => ({
      id,
      kind: "continuation",
      state: "active",
    })) ?? []),
  ];
}

/** Use positive terminal evidence from the activity projection, never a roster miss. */
export function shellEnded(
  entry: IndexMetadata | undefined,
  shellID: string,
  requireComplete: boolean,
): boolean {
  const inventory = entry?.activity?.work;
  if (
    entry?.activityAuthority !== "current" || entry.deleted ||
    !inventory?.fresh || requireComplete && !inventory.shellsComplete
  ) return false;
  return activityRecords(entry).some((record) =>
    record.kind === "shell" && record.id === shellID &&
    record.state === "terminal"
  );
}

export interface SessionInputs extends ReturnType<typeof sessionWork> {
  continuation?: boolean;
  /** Own pending permissions left after the approval policy. */
  permissions: readonly string[];
  nativePendingPermissions: number;
  /** Own pending questions and forms. */
  questions: number;
}

/** Borrow the adapter/instance declaration, never infer capabilities from names. */
export function supportsSettlement(
  adapter: { readonly supportsSettlement?: boolean } | undefined,
): boolean {
  return adapter?.supportsSettlement === true;
}

/** Session authority owns activity freshness; population is only a legacy fallback. */
export function isSessionActivityFresh(
  authority: IndexMetadata["activityAuthority"],
  unavailable: boolean,
  stale: boolean,
): boolean {
  if (authority === "stale" || unavailable) return false;
  if (authority === "current") return true;
  return !stale;
}

/** The sole server-side interpreter of adapter evidence and OTK acknowledgements.
 * Population/digest freshness is intentionally not an activity input. */
export class SessionSupervision {
  // Retain only details for the current committed token on hydrated rows.
  // A successor's run ID must not take custody of the earlier Seen mark.
  #acknowledged = new Map<string, TerminalProjection>();
  constructor(
    readonly instance: (id: string) => string = () => "",
    readonly finish?: (id: string) => number,
    readonly delivery?: (id: string) => PersistedDeliveryReceipt | undefined,
  ) {}
  forget(id: string): void {
    this.#acknowledged.delete(id);
  }
  #terminalEvidence(entry: IndexMetadata): TerminalProjection | undefined {
    const activity = entry.activity;
    if (!this.finish) return activity;
    const committed = this.finish(entry.id);
    if (committed > 0 && activity?.terminal === committed) {
      const {
        terminal,
        runID,
        outcome,
        terminalOrigin,
        terminalObservedLive,
        terminalFailure,
        delivered,
      } = activity;
      const evidence = {
        terminal,
        runID,
        outcome,
        terminalOrigin,
        terminalObservedLive,
        terminalFailure,
        delivered,
      };
      this.#acknowledged.set(entry.id, evidence);
      return evidence;
    }
    const before = this.#acknowledged.get(entry.id);
    if (before?.terminal === committed) return before;
    this.forget(entry.id);
  }
  terminalRun(entry: IndexMetadata): string | undefined {
    return this.#terminalEvidence(entry)?.runID;
  }
  #fresh(entry: IndexMetadata): boolean {
    const instance = this.instance(entry.id);
    return isSessionActivityFresh(
      entry.activityAuthority,
      this.#unavailable.has(instance),
      this.#stale.has(instance),
    );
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
  #unavailable = new Set<string>();
  #permissions?: (id: string, keys: readonly string[]) => readonly string[];
  available(isAvailable: boolean, instance = ""): boolean {
    const wasUnavailable = this.#unavailable.has(instance);
    if (isAvailable) {
      this.#unavailable.delete(instance);
      return wasUnavailable;
    }
    this.#unavailable.add(instance);
    return !wasUnavailable;
  }
  freshness(fresh: boolean, instance = ""): void {
    if (fresh) this.#stale.delete(instance);
    else this.#stale.add(instance);
  }
  forgetInstance(instance: string): void {
    this.#stale.delete(instance);
    this.#unavailable.delete(instance);
  }
  permissions(
    lookup: (id: string, keys: readonly string[]) => readonly string[],
  ): void {
    this.#permissions = lookup;
  }
  /** Fresh, human-owned native input evidence, independent of work details. */
  pendingInputs(
    entry: IndexMetadata,
  ): Pick<
    SessionInputs,
    "permissions" | "nativePendingPermissions" | "questions"
  > {
    if (!this.#fresh(entry)) {
      return { permissions: [], nativePendingPermissions: 0, questions: 0 };
    }
    const evidence = entry.activity;
    const keys = evidence?.permissions?.fresh ? evidence.permissions.keys : [];
    const selected = keys.length && this.#permissions
      ? new Set(this.#permissions(entry.id, keys))
      : undefined;
    return {
      permissions: selected ? keys.filter((id) => selected.has(id)) : keys,
      nativePendingPermissions: keys.length,
      questions: evidence?.inputs?.fresh ? evidence.inputs.keys.length : 0,
    };
  }
  session(
    entry: IndexMetadata,
    acknowledged: number,
    retainedTerminal = 0,
    inputs = this.inputs(entry),
    operation?: "blocked",
    opened = false,
  ) {
    const evidence = this.#terminalEvidence(entry);
    const terminal = this.finish?.(entry.id) ??
      resolveSessionTerminal(retainedTerminal, evidence);
    return this.#interpret(
      entry,
      acknowledged,
      terminal,
      evidence,
      inputs,
      operation,
      opened,
    );
  }
  /** Private candidate verdict for the existing observation transaction. */
  observeNative(
    entry: IndexMetadata,
    acknowledged: number,
    inputs = this.inputs(entry),
    operation?: "blocked",
    opened = false,
  ) {
    return this.#interpret(
      entry,
      acknowledged,
      Math.max(this.finish?.(entry.id) ?? 0, entry.activity?.terminal ?? 0),
      entry.activity,
      inputs,
      operation,
      opened,
    );
  }
  #interpret(
    entry: IndexMetadata,
    acknowledged: number,
    terminal: number,
    evidence: TerminalProjection | undefined,
    inputs: SessionInputs,
    operation: "blocked" | undefined,
    opened: boolean,
  ): Supervision & ReturnType<typeof sessionTransition> & {
    nativeActive: boolean;
    runID?: string;
  } {
    const outcome = terminal === evidence?.terminal
      ? evidence.outcome
      : undefined;
    const detail = terminal === evidence?.terminal
      ? {
        ...(evidence.runID ? { runID: evidence.runID } : {}),
        ...(evidence.terminalOrigin
          ? { terminalOrigin: evidence.terminalOrigin }
          : {}),
        ...(evidence.terminalObservedLive === undefined
          ? {}
          : { terminalObservedLive: evidence.terminalObservedLive }),
        ...(evidence.terminalFailure
          ? { terminalFailure: evidence.terminalFailure }
          : {}),
      }
      : {};
    // D81: the same exact receipt covers success and failure, without replacing
    // the outcome or creating a human acknowledgement.
    const unseen = terminal > acknowledged &&
      !deliveredTerminal(entry, terminal, evidence, this.delivery?.(entry.id));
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
        confirmed: !this.finish || terminal === entry.activity?.terminal
          ? entry.activity?.completion?.confirmed
          : undefined,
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
  inputs(
    entry: IndexMetadata,
    terminals: readonly number[] = [],
  ): SessionInputs {
    const ptys = terminals.map((id): PtyRecord => ({
      id,
      kind: "pty",
      state: "active",
    }));
    if (!this.#fresh(entry)) {
      return {
        ...sessionWork(ptys),
        permissions: [],
        nativePendingPermissions: 0,
        questions: 0,
      };
    }
    const projection = sessionWork([...activityRecords(entry), ...ptys]);
    const continuation = projection.items.some(({ kind }) =>
      kind === "continuation"
    );
    return {
      ...projection,
      ...(continuation ? { continuation } : {}),
      ...this.pendingInputs(entry),
    };
  }
}
