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
