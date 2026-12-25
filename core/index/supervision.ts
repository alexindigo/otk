// SPDX-License-Identifier: LGPL-3.0-only
import {
  type EvidenceInventory,
  type IndexMetadata,
  sessionTransition,
  type Supervision,
  type SupervisionEvidence,
} from "@otk/protocol";

type TerminalProjection = Pick<
  SupervisionEvidence,
  | "terminal"
  | "runID"
  | "outcome"
  | "terminalOrigin"
  | "terminalFailure"
  | "delivered"
>;

/** WP11's run-correlated parent receipt, independently of human acknowledgement. */
function deliveredTerminal(
  entry: IndexMetadata,
  terminal: number,
  evidence?: TerminalProjection,
): boolean {
  if (!evidence?.delivered) return false;
  const receipt = evidence.delivered;
  return receipt.parentID === entry.parentID &&
    terminal === evidence.terminal &&
    receipt.receipt.length > 0 &&
    Number.isSafeInteger(receipt.terminal) && receipt.terminal > 0 &&
    receipt.terminal === terminal &&
    (receipt.runID || evidence.runID
      ? !!receipt.runID && receipt.runID === evidence.runID
      : true);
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

/** Return the authoritative native terminal when hydrated native evidence
 * proves an existing retained finish token is stale and higher (e.g. a
 * pre-2.315 trailing non-qualifying double-idle timestamp). */
export function staleRetainedFinish(
  entry: IndexMetadata,
  retainedTerminal: number | undefined,
): number | undefined {
  const evidence = entry.activity;
  const terminal = evidence?.terminal;
  if (
    entry.deleted || !terminal || !Number.isSafeInteger(terminal) ||
    terminal <= 0 || !retainedTerminal || terminal >= retainedTerminal
  ) {
    return undefined;
  }
  if (
    evidence.terminalOrigin === "historical" ||
    deliveredTerminal(entry, terminal, evidence)
  ) {
    return terminal;
  }
  return undefined;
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
  /** Own pending questions. */
  questions: number;
  /** Own pending non-question session forms. */
  forms?: number;
  questionKeys?: readonly string[];
  formKeys?: readonly string[];
}

/** Whether a metadata row has any fresh pending user input across permissions, questions, or forms. */
export function hasFreshPendingInputs(
  entry: IndexMetadata | undefined,
): boolean {
  if (!entry || entry.deleted || entry.activityAuthority === "stale") {
    return false;
  }
  const activity = entry.activity;
  if (activity?.permissions?.fresh && activity.permissions.keys.length > 0) {
    return true;
  }
  if (activity?.questions !== undefined || activity?.forms !== undefined) {
    return !!(activity?.questions?.fresh &&
      activity.questions.keys.length > 0) ||
      !!(activity?.forms?.fresh && activity.forms.keys.length > 0);
  }
  return !!(activity?.inputs?.fresh && activity.inputs.keys.length > 0);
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
        terminalFailure,
        delivered,
      } = activity;
      const evidence = {
        terminal,
        runID,
        outcome,
        terminalOrigin,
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
    const newKey = (kind: "work" | "inputs" | "questions" | "forms") =>
      !!after?.[kind]?.fresh &&
      after[kind].keys.some((id) => !before?.[kind]?.keys.includes(id));
    return verdict.state === "working" && newKey("work") ||
      verdict.state === "needsYou" &&
        (newKey("inputs") || newKey("questions") || newKey("forms")) ||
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
  /** Fresh, human-owned native input evidence, independent of work details. */
  pendingInputs(
    entry: IndexMetadata,
  ): Pick<
    SessionInputs,
    "permissions" | "questions" | "forms" | "questionKeys" | "formKeys"
  > {
    if (!this.#fresh(entry)) {
      return {
        permissions: [],
        questions: 0,
        forms: 0,
        questionKeys: [],
        formKeys: [],
      };
    }
    const evidence = entry.activity;
    const keys = evidence?.permissions?.fresh ? evidence.permissions.keys : [];
    const selected = keys.length && this.#permissions
      ? new Set(this.#permissions(entry.id, keys))
      : undefined;
    const hasSplit = evidence?.questions !== undefined ||
      evidence?.forms !== undefined;
    const questionKeys = hasSplit
      ? (evidence?.questions?.fresh ? evidence.questions.keys : [])
      : (evidence?.inputs?.fresh ? evidence.inputs.keys : []);
    const formKeys = hasSplit
      ? (evidence?.forms?.fresh ? evidence.forms.keys : [])
      : [];
    return {
      permissions: selected ? keys.filter((id) => selected.has(id)) : keys,
      questions: questionKeys.length,
      forms: formKeys.length,
      questionKeys,
      formKeys,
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
        ...(evidence.terminalFailure
          ? { terminalFailure: evidence.terminalFailure }
          : {}),
      }
      : {};
    // D81: the same exact receipt covers success and failure, without replacing
    // the outcome or creating a human acknowledgement.
    const unseen = terminal > acknowledged &&
      !deliveredTerminal(entry, terminal, evidence);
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
        (inputs.work || inputs.permissions.length > 0 || inputs.questions > 0 ||
          (inputs.forms ?? 0) > 0),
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
        questions: 0,
        forms: 0,
        questionKeys: [],
        formKeys: [],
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
