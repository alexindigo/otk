// SPDX-License-Identifier: LGPL-3.0-only
import { SshReader, sshText } from "./wire.ts";

export class SshsigError extends Error {
  override name = "SshsigError";
}

export interface SshsigPreimage {
  namespace: "git";
  hash: "sha256" | "sha512";
  digest: Uint8Array;
}

/** OpenSSH PROTOCOL.sshsig section 3, restricted to canonical git preimages. */
export function parseSshsigPreimage(bytes: Uint8Array): SshsigPreimage {
  try {
    // 6 magic bytes, 4 string headers, "git", 6 hash name bytes, 64 digest bytes.
    if (bytes.length > 6 + 4 * 4 + 3 + 6 + 64) {
      throw new Error("Oversized SSHSIG preimage");
    }
    const reader = new SshReader(bytes);
    if (sshText.decode(reader.take(6)) !== "SSHSIG") {
      throw new Error("Expected SSHSIG magic");
    }
    if (sshText.decode(reader.string()) !== "git") {
      throw new Error("Only the git signing namespace is allowed");
    }
    if (reader.string().length) {
      throw new Error("Expected empty SSHSIG reserved field");
    }
    const hash = sshText.decode(reader.string());
    if (hash !== "sha256" && hash !== "sha512") {
      throw new Error("Expected an SSHSIG SHA-2 hash");
    }
    const digest = reader.string();
    if (digest.length !== (hash === "sha256" ? 32 : 64)) {
      throw new Error("Wrong SSHSIG digest length");
    }
    reader.finish();
    return { namespace: "git", hash, digest };
  } catch (cause) {
    throw new SshsigError(
      cause instanceof Error ? cause.message : "Invalid SSHSIG preimage",
      { cause },
    );
  }
}

export function checkSignFlags(keyType: string, flags: number): boolean {
  return keyType === "ssh-rsa" ? flags === 0x02 || flags === 0x04 : flags === 0;
}
