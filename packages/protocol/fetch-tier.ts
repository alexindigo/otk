// SPDX-License-Identifier: LGPL-3.0-only

export interface FetchIdentity {
  instanceID: string | null;
  id: string;
}

export interface FetchContext {
  currentSession?: FetchIdentity;
}

/** Inputs from the respective owners, not scheduling priority from the wire. */
export type FetchDemand = {
  kind: "content";
  session: FetchIdentity & { instanceID: string };
  /** Membership in the owner's authoritative attention summary. */
  attention: boolean;
};

export interface FetchTier {
  step: 1 | "1a";
  lane: "interactive";
  reservation?: "current" | "attention";
}

export const FETCH_SLOTS = Object.freeze({
  current: 1,
  attention: 1,
  background: 1,
});

function sameIdentity(a: FetchIdentity, b: FetchIdentity | undefined): boolean {
  return b !== undefined && a.instanceID === b.instanceID && a.id === b.id;
}

/** Content fetch reservation order. */
export function fetchTier(
  demand: FetchDemand,
  context: FetchContext,
): FetchTier | undefined {
  if (sameIdentity(demand.session, context.currentSession)) {
    return { step: 1, lane: "interactive", reservation: "current" };
  }
  if (demand.attention) {
    return { step: "1a", lane: "interactive", reservation: "attention" };
  }
  return undefined;
}
