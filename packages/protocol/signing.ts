// SPDX-License-Identifier: LGPL-3.0-only

export type SigningScope = {
  kind: "project" | "program" | "default";
  id: string;
};
export interface SigningKeyRef {
  holderID: string;
  fingerprint: string;
}
export interface SigningKey {
  fingerprint: string;
  /** Base64 of the SSH public key blob. */
  publicKey: string;
  label: string;
  sourceID: string;
  volunteered: boolean;
  online: boolean;
}
export interface SigningSource {
  id: string;
  kind: "agent-socket";
  path: string;
  label: string;
  status: "unchecked" | "online" | "offline";
}
export interface SigningPoolEntry extends SigningKeyRef {
  publicKey: string;
  label: string;
  holderLabel?: string;
  online: boolean;
}
export interface SigningPeer {
  id: string;
  address: string | null;
  label: string;
  lastSeen: number | null;
  online: boolean;
}
export interface DesiredSigning {
  key: SigningKeyRef;
  source: SigningScope;
}
export interface SigningPolicyEntry {
  scope: SigningScope;
  setting: SigningKeyRef | "inherit";
  desired?: DesiredSigning;
}
export interface SigningFrame {
  t: "signing";
  revision: number;
  installation: { id: string; label?: string };
  acceptPeers?: boolean;
  peers?: SigningPeer[];
  sources: SigningSource[];
  keys: SigningKey[];
  pool: SigningPoolEntry[];
  policy: SigningPolicyEntry[];
}
export interface SigningConflict {
  t: "signing.conflict";
  survivor: string;
  retired: string;
  kept: SigningKeyRef | "inherit";
  discarded: SigningKeyRef;
}
export interface SigningSet {
  scope: SigningScope;
  key: SigningKeyRef | "inherit";
}
export interface SigningVolunteer {
  sourceID: string;
  fingerprint: string;
  volunteered: boolean;
}
