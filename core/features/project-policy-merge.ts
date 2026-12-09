// SPDX-License-Identifier: LGPL-3.0-only
import type { SigningConflict } from "@otk/protocol";
import type { SigningStore, StoreWrite } from "@otk/store";

export function mergeProjectSigningPolicy(
  store: SigningStore,
  retired: string,
  survivor: string,
  tx: StoreWrite,
): SigningConflict | undefined {
  const scope = { kind: "project", id: retired } as const;
  const discarded = store.policy(scope);
  if (!discarded) return;
  const kept = store.policy({ kind: "project", id: survivor });
  store.setPolicy(scope, undefined, tx);
  if (
    kept?.fingerprint === discarded.fingerprint &&
    kept.holderID === discarded.holderID &&
    JSON.stringify(kept.allowed) === JSON.stringify(discarded.allowed)
  ) return;
  return {
    t: "signing.conflict",
    survivor,
    retired,
    kept: kept ?? "inherit",
    discarded,
  };
}
