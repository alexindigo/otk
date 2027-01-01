// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import type { DeliveryWitness } from "./delivery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";

const prefix = "native.delivery.";
let lastObservationMs = 0;
let observationSeq = 0;

/** Monotonic lexicographically sortable key preserving FIFO scan order while
 * remaining globally unique across processes and same-millisecond bursts. */
export function observationKey(now = Date.now()): string {
  const ms = Math.max(0, Math.floor(now));
  if (ms > lastObservationMs) {
    lastObservationMs = ms;
    observationSeq = 0;
  } else {
    observationSeq++;
  }
  return `${prefix}${String(lastObservationMs).padStart(16, "0")}-${
    String(observationSeq).padStart(6, "0")
  }-${crypto.randomUUID()}`;
}

export interface DeliveryObservation {
  parentID: SessionID;
  witness?: DeliveryWitness;
  refresh?: true;
  full?: true;
}

export interface PendingDeliveryObservation {
  key: string;
  observation?: DeliveryObservation;
}

function decodeObservation(value: unknown): DeliveryObservation | undefined {
  if (!value || typeof value !== "object" || !("parentID" in value)) return;
  if (typeof value.parentID !== "string" || !ids.is(value.parentID)) return;
  const refresh = "refresh" in value && value.refresh === true;
  const full = "full" in value && value.full === true;
  const witness = "witness" in value ? value.witness : undefined;
  if (witness !== undefined) {
    if (
      !witness || typeof witness !== "object" || !("id" in witness) ||
      typeof witness.id !== "string" || !witness.id
    ) return;
    const call = "call" in witness ? witness.call : undefined;
    if (call !== undefined && typeof call !== "string") return;
    return {
      parentID: value.parentID as SessionID,
      witness: { id: witness.id, ...(call === undefined ? {} : { call }) },
      ...(refresh && { refresh: true as const }),
      ...(full && { full: true as const }),
    };
  }
  return {
    parentID: value.parentID as SessionID,
    ...(refresh && { refresh: true as const }),
    ...(full && { full: true as const }),
  };
}

/** Native SSE hints wake V2's own A10 reader. Only the reader acquires or
 * withdraws delivered-child evidence by proving the matching native row. */
export class DeliveryObservations {
  constructor(readonly storage: () => Storage | undefined) {}

  async remember(
    observation: DeliveryObservation,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    // Immutable keys let the reader retire its exact cut without consuming a
    // newer hint for the same parent or native message.
    await this.storage()?.put(
      { key: observationKey(), value: observation },
      { signal },
    );
  }

  async pendingPage(
    limit: number,
    signal: AbortSignal,
    cursor?: string,
  ): Promise<{ items: PendingDeliveryObservation[]; cursor?: string }> {
    signal.throwIfAborted();
    const result = await this.storage()?.scan(
      { prefix, ...(cursor !== undefined ? { cursor } : {}), limit },
      { signal },
    );
    return {
      items: result?.items.map(function observation({ key, value }) {
        return { key, observation: decodeObservation(value) };
      }) ?? [],
      ...(result?.cursor !== undefined ? { cursor: result.cursor } : {}),
    };
  }

  async pending(
    limit: number,
    signal: AbortSignal,
  ): Promise<PendingDeliveryObservation[]> {
    return (await this.pendingPage(limit, signal)).items;
  }

  async retire(keys: readonly string[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!keys.length) return;
    await this.storage()?.batch({
      writes: keys.map(function remove(key) {
        return { kind: "delete", key };
      }),
    }, { signal });
  }
}
