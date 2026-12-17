// SPDX-License-Identifier: LGPL-3.0-only

export type SigningScope = {
  kind: "project" | "program" | "default";
  id: string;
};
export interface SigningKeyRef {
  holderID: string;
  fingerprint: string;
}
/** The absence of additional keys is the existing singleton wire shape. */
export interface SigningSelection extends SigningKeyRef {
  allowed?: readonly SigningKeyRef[];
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
export interface SigningSshHost {
  alias: string;
  hostname: string;
  user: string;
  port: number;
  fingerprint: string;
}
export interface SigningSshHostRemove {
  alias: string;
}
export interface DesiredSigning {
  key: SigningSelection;
  source: SigningScope;
}
export interface SigningPolicyEntry {
  scope: SigningScope;
  setting: SigningSelection | "inherit";
  desired?: DesiredSigning;
}
export interface SigningFrame {
  t: "signing";
  revision: number;
  installation: { id: string; label?: string };
  acceptPeers?: boolean;
  peers?: SigningPeer[];
  sshHosts?: SigningSshHost[];
  sources: SigningSource[];
  keys: SigningKey[];
  pool: SigningPoolEntry[];
  policy: SigningPolicyEntry[];
}
export interface SigningConflict {
  t: "signing.conflict";
  survivor: string;
  retired: string;
  kept: SigningSelection | "inherit";
  discarded: SigningSelection;
}
export interface SigningSet {
  scope: SigningScope;
  key: SigningSelection | "inherit";
}
export interface SigningVolunteer {
  sourceID: string;
  fingerprint: string;
  volunteered: boolean;
}
