// SPDX-License-Identifier: LGPL-3.0-only
import {
  type EvidenceInventory,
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

/** Use the same shell records as the activity projection; only a complete
 * roster can prove absence, but recovery can also join a named endpoint. */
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
  const records = activityRecords(entry);
  if (
    records.some((record) =>
      record.kind === "shell" && record.id === shellID &&
      record.state === "terminal"
    )
  ) return true;
  return inventory.shellsComplete === true && !inventory.keys.includes(shellID);
}

export interface SessionInputs extends ReturnType<typeof sessionWork> {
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
    operation?: "blocked",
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
  inputs(
    entry: IndexMetadata,
    terminals: readonly number[] = [],
  ): SessionInputs {
    const evidence = entry.activity;
    const ptys = terminals.map((id): PtyRecord => ({
      id,
      kind: "pty",
      state: "active",
    }));
    if (!this.#fresh(entry)) {
      return { ...sessionWork(ptys), permissions: [], questions: 0 };
    }
    const keys = evidence?.permissions?.fresh ? evidence.permissions.keys : [];
    const selected = keys.length && this.#permissions
      ? new Set(this.#permissions(entry.id, keys))
      : undefined;
    const permissions = selected ? keys.filter((id) => selected.has(id)) : keys;
    const projection = sessionWork([...activityRecords(entry), ...ptys]);
    const continuation = projection.items.some(({ kind }) =>
      kind === "continuation"
    );
    return {
      ...projection,
      ...(continuation ? { continuation } : {}),
      permissions,
      questions: evidence?.inputs?.fresh ? evidence.inputs.keys.length : 0,
    };
  }
}
