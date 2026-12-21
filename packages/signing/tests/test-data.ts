// SPDX-License-Identifier: LGPL-3.0-only
import { concat, sshString } from "../wire.ts";

const text = new TextEncoder();

export function preimage(
  namespace = "git",
  hash = "sha512",
  digestLength = 64,
  reserved = "",
  magic = "SSHSIG",
): Uint8Array<ArrayBuffer> {
  return concat(
    text.encode(magic),
    sshString(text.encode(namespace)),
    sshString(text.encode(reserved)),
    sshString(text.encode(hash)),
    sshString(new Uint8Array(digestLength).fill(0xac)),
  );
}

export const hostboundPublickey = "publickey-hostbound-v00@openssh.com";

export function userauth(
  key: Uint8Array,
  overrides: {
    sessionID?: Uint8Array;
    type?: number;
    user?: string;
    service?: string;
    method?: string;
    signed?: number;
    algorithm?: string;
    hostKey?: Uint8Array;
  } = {},
): Uint8Array<ArrayBuffer> {
  return concat(
    sshString(overrides.sessionID ?? new Uint8Array(32).fill(1)),
    Uint8Array.of(overrides.type ?? 50),
    sshString(text.encode(overrides.user ?? "git")),
    sshString(text.encode(overrides.service ?? "ssh-connection")),
    sshString(text.encode(overrides.method ?? "publickey")),
    Uint8Array.of(overrides.signed ?? 1),
    sshString(text.encode(overrides.algorithm ?? "ssh-ed25519")),
    sshString(key),
    ...(overrides.hostKey ? [sshString(overrides.hostKey)] : []),
  );
}
