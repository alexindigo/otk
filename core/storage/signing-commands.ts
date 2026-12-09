// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReceiptKey,
  RequestRecord,
  Requests,
  SigningStore,
  StoreWrite,
  WriterPublication,
  WriterRegistry,
} from "@otk/store";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { metadataReceipt } from "../requests/policies.ts";
import { HarnessError } from "@otk/harness";
import type { SigningScope } from "@otk/protocol";
import { requireSigningScope } from "../features/signing-policy.ts";
import {
  type SigningVolunteerFacts,
  writeSigningVolunteer,
} from "../features/signing-holder.ts";

export const signingChangedReceipt = metadataReceipt(
  "signing-changed",
  function parseSigningChange(value): true {
    if (value !== true) throw new TypeError("Invalid signing change receipt");
    return true;
  },
);

type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
type PeerCompletion<T> = {
  input: Fence & T;
  result: { record: Readonly<RequestRecord>; value: true; changed: boolean };
};
export type SigningPeerCompletionCommands = {
  "signing.peers.add": PeerCompletion<{ address: string }>;
  "signing.peers.remove": PeerCompletion<{ id: string }>;
  "signing.peers.accept": PeerCompletion<{ accept: boolean }>;
};

type KeyWitness = { holderID: string; fingerprint: string };
type Selection = KeyWitness & { allowed?: readonly KeyWitness[] };
export type SigningCompletionCommands = SigningPeerCompletionCommands & {
  "signing.volunteer": PeerCompletion<SigningVolunteerFacts>;
  "signing.set": PeerCompletion<{
    scope: SigningScope;
    selection?: Selection;
    offered: readonly KeyWitness[];
  }>;
};

export type SigningTransportCommands = {
  "signing.peers.enroll": {
    input: { id: string; label: string; address?: string };
    result: { accepted: boolean; changed: boolean };
  };
  "signing.peers.disconnect": {
    input: { id: string };
    result: { changed: boolean };
  };
};

export interface SigningPeerWrites {
  enroll(
    input: SigningTransportCommands["signing.peers.enroll"]["input"],
  ): Promise<boolean>;
  disconnect(id: string): Promise<void>;
}

export function signingTransportRegistry(
  store: SigningStore,
): WriterRegistry<SigningTransportCommands> {
  return {
    "signing.peers.enroll": function enrollPeer({ id, label, address }, tx) {
      // Mirror #sync's route admission at the authoritative write boundary.
      const allowed = !!address || store.acceptsPeers() ||
        store.peers().some((row) => !!row.address);
      const accepted = allowed && store.seePeer(id, label, address, tx);
      return { accepted, changed: store.pendingChanges(tx) };
    },
    "signing.peers.disconnect": function disconnectPeer({ id }, tx) {
      // A loss queued behind removal must not re-enroll the removed peer.
      // Read the label in the transaction so loss cannot overwrite a newer hello.
      const peer = store.peers().find((row) => row.id === id);
      if (peer) store.seePeer(id, peer.label, undefined, tx);
      return { changed: store.pendingChanges(tx) };
    },
  };
}

export function signingCompletionRegistry(
  store: SigningStore,
  requests: Requests,
  programs: Parameters<typeof requireSigningScope>[2],
  order: Parameters<typeof requireSigningScope>[3],
  now: () => number = Date.now,
): WriterRegistry<SigningCompletionCommands> {
  function complete(
    method: keyof SigningCompletionCommands,
    fence: Fence,
    tx: StoreWrite,
    write: (scope: StoreWrite) => void,
  ) {
    const receipt = signingChangedReceipt;
    const result = completeLocalTransaction(
      tx,
      (scope) => {
        write(scope);
        return true as const;
      },
      receipt.encode,
      receipt.validate,
      (patch, scope) => {
        const record = requests.transition(fence.key, fence.expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope);
        if (record.method !== method || record.execution !== "local") {
          throw new Error("Receipt does not match signing change");
        }
        return record;
      },
    );
    return { ...result, changed: store.pendingChanges(tx) };
  }
  return {
    "signing.volunteer": function volunteerSigningKey(input, tx) {
      return complete(
        "signing.volunteer",
        input,
        tx,
        (scope) => writeSigningVolunteer(store, input, scope),
      );
    },
    "signing.set": function setSigningSelection(input, tx) {
      return complete(
        "signing.set",
        input,
        tx,
        function writeSigningSelection(scope) {
          requireSigningScope(
            input.key.principal,
            input.scope,
            programs,
            order,
          );
          const local = store.installationID();
          if (!local) {
            throw new Error(
              "Signing installation is not initialized",
            );
          }
          const { selection } = input;
          if (
            selection &&
            (selection.allowed ?? [selection]).some((ref) =>
              ref.holderID === local
                ? !store.key(ref.fingerprint)?.volunteered
                : !input.offered.some(({ holderID, fingerprint }) =>
                  holderID === ref.holderID && fingerprint === ref.fingerprint
                )
            )
          ) throw new HarnessError("params", "Signing key is not in the pool");
          store.setPolicy(input.scope, selection, scope);
        },
      );
    },
    "signing.peers.add": function addSigningPeer(input, tx) {
      return complete(
        "signing.peers.add",
        input,
        tx,
        (scope) => store.addPeer(input.address, scope),
      );
    },
    "signing.peers.remove": function removeSigningPeer(input, tx) {
      return complete(
        "signing.peers.remove",
        input,
        tx,
        (scope) => store.removePeer(input.id, scope),
      );
    },
    "signing.peers.accept": function setSigningPeerAdmission(input, tx) {
      return complete(
        "signing.peers.accept",
        input,
        tx,
        (scope) => store.setAcceptsPeers(input.accept, scope),
      );
    },
  };
}

export function projectSigningAcks(store: SigningStore) {
  return function publishAcknowledgedSigningChange(
    publication: WriterPublication<
      SigningCompletionCommands & SigningTransportCommands
    >,
  ): undefined {
    if (publication.value.changed) store.publishCommitted();
    return undefined;
  };
}

export function signingWriterRejection(error: unknown): never {
  if (
    error instanceof Error && error.name === "WriterRejected" &&
    error.cause === undefined &&
    [
      "Unknown program",
      "Unknown project",
      "Signing key is not in the pool",
      "Unknown signing key",
      "Signing key was not discovered on this source",
      "Signing key is already volunteered from another source",
    ].includes(error.message)
  ) {
    throw new HarnessError("params", error.message);
  }
  throw error;
}
