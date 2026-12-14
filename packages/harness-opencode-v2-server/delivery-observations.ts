// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import type { DeliveryWitness } from "./delivery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";

const prefix = "native.delivery.";
export interface DeliveryObservation {
  parentID: SessionID;
  witness?: DeliveryWitness;
  refresh?: true;
}

export interface PendingDeliveryObservation {
  key: string;
  observation?: DeliveryObservation;
}

function decodeObservation(value: unknown): DeliveryObservation | undefined {
  if (!value || typeof value !== "object" || !("parentID" in value)) return;
  if (typeof value.parentID !== "string" || !ids.is(value.parentID)) return;
  const refresh = "refresh" in value && value.refresh === true;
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
    };
  }
  return {
    parentID: value.parentID as SessionID,
    ...(refresh && { refresh: true as const }),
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
      { key: prefix + crypto.randomUUID(), value: observation },
      { signal },
    );
  }

  async pending(
    limit: number,
    signal: AbortSignal,
  ): Promise<PendingDeliveryObservation[]> {
    signal.throwIfAborted();
    const result = await this.storage()?.scan({ prefix, limit }, { signal });
    return result?.items.map(function observation({ key, value }) {
      return { key, observation: decodeObservation(value) };
    }) ?? [];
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
