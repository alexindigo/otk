// SPDX-License-Identifier: LGPL-3.0-only
import type { DeliveryWitness } from "./delivery.ts";
import type { DeliveryPage, DeliveryScanIntent } from "./delivery-index.ts";
import type {
  DeliveryObservation,
  DeliveryObservations,
} from "./delivery-observations.ts";

export type ScanIntent = DeliveryScanIntent;

export interface WitnessWork {
  witness: DeliveryWitness;
  observations: string[];
  ticket: number;
}

export interface ScanPass {
  intent: ScanIntent;
  after?: string;
  observations: string[];
}

export interface QueuedScan {
  intent: ScanIntent;
  observations: string[];
  ticket: number;
}

export type ParentDeliveryState =
  | {
    kind: "retire";
    observations: string[];
    ticket: number;
  }
  | {
    kind: "active";
    witnesses: Map<string, WitnessWork>;
    inFlight?: ScanPass;
    queued?: QueuedScan;
  };

export type DeliveryStep =
  | {
    epoch: number;
    kind: "retire";
    parentID: string;
    observations: readonly string[];
    ticket: number;
  }
  | {
    epoch: number;
    kind: "witness";
    parentID: string;
    witnessKey: string;
    witness: DeliveryWitness;
    observations: readonly string[];
    ticket: number;
  }
  | {
    epoch: number;
    kind: "scan";
    parentID: string;
    intent: ScanIntent;
    after?: string;
    observations: readonly string[];
    fromQueued: boolean;
    ticket?: number;
  };

const SCAN_INTENT_RANK: Record<ScanIntent, number> = {
  check: 0,
  tail: 1,
  full: 2,
};

/** Combine two scan intents preserving the stronger scope ("check" < "tail" < "full"). */
export function mergeScanIntent(a: ScanIntent, b: ScanIntent): ScanIntent {
  return SCAN_INTENT_RANK[a] >= SCAN_INTENT_RANK[b] ? a : b;
}

/** Map a durable DeliveryObservation's scan flags to a ScanIntent. */
export function observationScanIntent(
  observation: Pick<DeliveryObservation, "refresh" | "full">,
): ScanIntent {
  if (observation.full) return "full";
  if (observation.refresh) return "tail";
  return "check";
}

/** Collect every observation key currently owned by one parent's state. */
export function collectStateObservationKeys(
  state: ParentDeliveryState,
): string[] {
  if (state.kind === "retire") return [...state.observations];
  return [
    ...[...state.witnesses.values()].flatMap((w) => w.observations),
    ...(state.inFlight?.observations ?? []),
    ...(state.queued?.observations ?? []),
  ];
}

/** Determine which observation keys are safe to retire after executing a step. */
export function retireKeysForStep(
  step: DeliveryStep,
  page: Pick<DeliveryPage, "after" | "witnessOutcome">,
): readonly string[] {
  if (page.after !== undefined) return [];
  if (
    step.kind === "witness" &&
    (page.witnessOutcome === "missing" || page.witnessOutcome === "pending")
  ) {
    return [];
  }
  return step.observations;
}

/** Single owner for per-parent delivery work and durable observation keys.
 * Maintains the total key-ownership invariant: every key in #ownedKeys belongs
 * to exactly one observation list across #entries. */
export class DeliveryQueue {
  readonly #entries = new Map<string, ParentDeliveryState>();
  readonly #ownedKeys = new Set<string>();
  #highWaterKey?: string;
  #verifyFromStart = false;
  #epoch = 0;
  #ticket = 0;
  readonly #maxPending: number;

  constructor(maxPending: number) {
    this.#maxPending = maxPending;
  }

  get size(): number {
    return this.#entries.size;
  }

  get ownedKeyCount(): number {
    return this.#ownedKeys.size;
  }

  get highWaterKey(): string | undefined {
    return this.#highWaterKey;
  }

  get needsVerification(): boolean {
    return this.#verifyFromStart;
  }

  referencedKeys(): string[] {
    return [...this.#entries.values()].flatMap(collectStateObservationKeys);
  }

  clear(): void {
    this.#epoch++;
    this.#entries.clear();
    this.#ownedKeys.clear();
    this.#highWaterKey = undefined;
    this.#verifyFromStart = false;
  }

  async load(
    observations: DeliveryObservations,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ loaded: boolean; more: boolean }> {
    const epoch = this.#epoch;
    const startCursor = this.#highWaterKey;
    const page = await observations.pendingPage(limit, signal, startCursor);
    signal.throwIfAborted();
    if (epoch !== this.#epoch) return { loaded: false, more: false };
    const invalid: string[] = [];
    let loaded = false;
    let maxValidKey = startCursor;
    for (const { key, observation } of page.items) {
      if (!observation) {
        invalid.push(key);
      } else {
        if (maxValidKey === undefined || key > maxValidKey) {
          maxValidKey = key;
        }
        if (!this.#ownedKeys.has(key)) {
          this.#enqueueObservation(key, observation);
          loaded = true;
        }
      }
    }
    if (invalid.length) {
      await observations.retire(invalid, signal);
      if (epoch !== this.#epoch) return { loaded: false, more: false };
    }
    if (this.#entries.size === 0 && this.#ownedKeys.size === 0) {
      if (page.cursor !== undefined) {
        this.#highWaterKey = page.cursor;
        this.#verifyFromStart = true;
      } else if (startCursor === undefined) {
        this.#highWaterKey = undefined;
        this.#verifyFromStart = false;
      } else {
        this.#highWaterKey = undefined;
        this.#verifyFromStart = true;
      }
    } else {
      const candidate = page.cursor ?? maxValidKey;
      if (
        candidate !== undefined &&
        (this.#highWaterKey === undefined || candidate > this.#highWaterKey)
      ) {
        this.#highWaterKey = candidate;
      }
    }
    return {
      loaded: loaded || invalid.length > 0,
      more: page.cursor !== undefined,
    };
  }

  #mergeQueued(
    state: Extract<ParentDeliveryState, { kind: "active" }>,
    intent: ScanIntent,
    keys: readonly string[],
  ): void {
    if (state.queued) {
      state.queued.intent = mergeScanIntent(state.queued.intent, intent);
      if (keys.length) state.queued.observations.push(...keys);
      state.queued.ticket = ++this.#ticket;
    } else {
      state.queued = {
        intent,
        observations: [...keys],
        ticket: ++this.#ticket,
      };
    }
  }

  #enqueueObservation(key: string, observation: DeliveryObservation): void {
    if (this.#ownedKeys.has(key)) return;
    this.#ownedKeys.add(key);
    const existing = this.#entries.get(observation.parentID);
    if (existing?.kind === "retire") {
      existing.observations.push(key);
      existing.ticket = ++this.#ticket;
      return;
    }
    const state = existing ?? {
      kind: "active" as const,
      witnesses: new Map<string, WitnessWork>(),
    };
    if (!existing) this.#entries.set(observation.parentID, state);
    const explicitScan = observation.full === true ||
      observation.refresh === true;
    const witness = observation.witness;
    const witnessKey = witness
      ? JSON.stringify([witness.id, witness.call])
      : undefined;
    const witnessFits = witnessKey !== undefined &&
      (state.witnesses.has(witnessKey) ||
        state.witnesses.size < this.#maxPending);
    if (
      witness !== undefined && witnessKey !== undefined && witnessFits &&
      !explicitScan
    ) {
      const prev = state.witnesses.get(witnessKey);
      if (prev) {
        prev.observations.push(key);
        prev.ticket = ++this.#ticket;
      } else {
        state.witnesses.set(witnessKey, {
          witness,
          observations: [key],
          ticket: ++this.#ticket,
        });
      }
      return;
    }
    if (witness !== undefined && witnessKey !== undefined && witnessFits) {
      const prev = state.witnesses.get(witnessKey);
      if (prev) {
        prev.ticket = ++this.#ticket;
      } else {
        state.witnesses.set(witnessKey, {
          witness,
          observations: [],
          ticket: ++this.#ticket,
        });
      }
    }
    const intent: ScanIntent = explicitScan
      ? observationScanIntent(observation)
      : witness !== undefined
      ? "tail"
      : "check";
    this.#mergeQueued(state, intent, [key]);
  }

  enqueueDirect(
    parentID: string,
    witnesses: readonly DeliveryWitness[],
    intent?: ScanIntent,
  ): void {
    const existing = this.#entries.get(parentID);
    if (existing?.kind === "retire") return;
    const state = existing ?? {
      kind: "active" as const,
      witnesses: new Map<string, WitnessWork>(),
    };
    let nextIntent = intent;
    for (const witness of witnesses) {
      const witnessKey = JSON.stringify([witness.id, witness.call]);
      const prev = state.witnesses.get(witnessKey);
      if (prev) {
        prev.ticket = ++this.#ticket;
      } else if (state.witnesses.size < this.#maxPending) {
        state.witnesses.set(witnessKey, {
          witness,
          observations: [],
          ticket: ++this.#ticket,
        });
      } else {
        nextIntent = nextIntent ? mergeScanIntent(nextIntent, "tail") : "tail";
      }
    }
    if (nextIntent !== undefined) {
      this.#mergeQueued(state, nextIntent, []);
    }
    if (
      !existing && (state.witnesses.size > 0 || state.queued !== undefined)
    ) {
      this.#entries.set(parentID, state);
    }
  }

  markRetired(parentID: string): void {
    const existing = this.#entries.get(parentID);
    const allKeys = existing ? collectStateObservationKeys(existing) : [];
    this.#entries.set(parentID, {
      kind: "retire",
      observations: allKeys,
      ticket: ++this.#ticket,
    });
  }

  peek(): DeliveryStep | undefined {
    for (const [parentID, state] of this.#entries) {
      if (state.kind !== "active") continue;
      const firstWitness = state.witnesses.entries().next().value;
      if (firstWitness) {
        const [witnessKey, work] = firstWitness;
        return {
          epoch: this.#epoch,
          kind: "witness",
          parentID,
          witnessKey,
          witness: work.witness,
          observations: [...work.observations],
          ticket: work.ticket,
        };
      }
    }
    for (const [parentID, state] of this.#entries) {
      if (state.kind === "retire") {
        return {
          epoch: this.#epoch,
          kind: "retire",
          parentID,
          observations: [...state.observations],
          ticket: state.ticket,
        };
      }
      if (state.inFlight) {
        return {
          epoch: this.#epoch,
          kind: "scan",
          parentID,
          intent: state.inFlight.intent,
          after: state.inFlight.after,
          observations: [...state.inFlight.observations],
          fromQueued: false,
        };
      }
      if (state.queued) {
        return {
          epoch: this.#epoch,
          kind: "scan",
          parentID,
          intent: state.queued.intent,
          observations: [...state.queued.observations],
          fromQueued: true,
          ticket: state.queued.ticket,
        };
      }
    }
    return undefined;
  }

  fail(step: DeliveryStep): void {
    if (step.epoch !== this.#epoch) return;
    const state = this.#entries.get(step.parentID);
    if (!state) return;
    this.#entries.delete(step.parentID);
    this.#entries.set(step.parentID, state);
  }

  commit(
    step: DeliveryStep,
    page: Pick<DeliveryPage, "after" | "witnessOutcome">,
    retiredKeys: readonly string[],
  ): void {
    if (step.epoch !== this.#epoch) return;
    const retiredSet = new Set(retiredKeys);
    for (const key of retiredSet) this.#ownedKeys.delete(key);
    const state = this.#entries.get(step.parentID);
    if (state) {
      if (state.kind === "retire") {
        if (retiredSet.size) {
          state.observations = state.observations.filter((k) =>
            !retiredSet.has(k)
          );
        }
        if (
          step.kind === "retire" &&
          page.after === undefined &&
          state.ticket === step.ticket &&
          state.observations.length === 0
        ) {
          this.#entries.delete(step.parentID);
        } else {
          this.#entries.delete(step.parentID);
          this.#entries.set(step.parentID, state);
        }
      } else if (step.kind === "witness") {
        const live = state.witnesses.get(step.witnessKey);
        if (page.after !== undefined) {
          this.#entries.delete(step.parentID);
          this.#entries.set(step.parentID, state);
        } else {
          const needsTail = page.witnessOutcome === "missing" ||
            page.witnessOutcome === "pending";
          if (needsTail) {
            if (live) {
              if (live.ticket === step.ticket) {
                const moved = retiredSet.size
                  ? live.observations.filter((k) => !retiredSet.has(k))
                  : live.observations;
                state.witnesses.delete(step.witnessKey);
                this.#mergeQueued(state, "tail", moved);
              } else {
                const stepSet = new Set(step.observations);
                const moved = live.observations.filter((k) =>
                  stepSet.has(k) && !retiredSet.has(k)
                );
                live.observations = live.observations.filter((k) =>
                  !stepSet.has(k) && !retiredSet.has(k)
                );
                this.#mergeQueued(state, "tail", moved);
              }
            } else {
              this.#mergeQueued(state, "tail", []);
            }
          } else if (live) {
            if (retiredSet.size) {
              live.observations = live.observations.filter((k) =>
                !retiredSet.has(k)
              );
            }
            if (
              live.ticket === step.ticket && live.observations.length === 0
            ) {
              state.witnesses.delete(step.witnessKey);
            }
          }
          if (
            state.witnesses.size === 0 && !state.inFlight && !state.queued
          ) {
            this.#entries.delete(step.parentID);
          } else {
            this.#entries.delete(step.parentID);
            this.#entries.set(step.parentID, state);
          }
        }
      } else if (step.kind === "scan") {
        if (step.fromQueued) {
          const queued = state.queued;
          if (page.after !== undefined) {
            if (queued && queued.ticket === step.ticket) {
              const obs = retiredSet.size
                ? queued.observations.filter((k) => !retiredSet.has(k))
                : queued.observations;
              state.inFlight = {
                intent: step.intent,
                after: page.after,
                observations: obs,
              };
              state.queued = undefined;
            } else if (queued) {
              const stepSet = new Set(step.observations);
              const inFlightObs = queued.observations.filter((k) =>
                stepSet.has(k) && !retiredSet.has(k)
              );
              queued.observations = queued.observations.filter((k) =>
                !stepSet.has(k) && !retiredSet.has(k)
              );
              state.inFlight = {
                intent: step.intent,
                after: page.after,
                observations: inFlightObs,
              };
            } else {
              state.inFlight = {
                intent: step.intent,
                after: page.after,
                observations: [],
              };
            }
          } else if (queued) {
            if (retiredSet.size) {
              queued.observations = queued.observations.filter((k) =>
                !retiredSet.has(k)
              );
            }
            if (
              queued.ticket === step.ticket && queued.observations.length === 0
            ) {
              state.queued = undefined;
            }
          }
        } else {
          const inFlight = state.inFlight;
          if (inFlight) {
            if (retiredSet.size) {
              inFlight.observations = inFlight.observations.filter((k) =>
                !retiredSet.has(k)
              );
            }
            if (page.after !== undefined) {
              inFlight.after = page.after;
            } else {
              state.inFlight = undefined;
            }
          }
        }
        if (state.witnesses.size === 0 && !state.inFlight && !state.queued) {
          this.#entries.delete(step.parentID);
        } else {
          this.#entries.delete(step.parentID);
          this.#entries.set(step.parentID, state);
        }
      }
    }
    if (
      this.#entries.size === 0 &&
      this.#ownedKeys.size === 0 &&
      this.#highWaterKey !== undefined
    ) {
      this.#highWaterKey = undefined;
      this.#verifyFromStart = true;
    }
  }
}
