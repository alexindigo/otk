// SPDX-License-Identifier: LGPL-3.0-only
import { SshReader, sshText } from "./wire.ts";
import { signingKeyType, validateSshHostKey } from "./keys.ts";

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

const hostboundMethod = "publickey-hostbound-v00@openssh.com";

function matchesUserauthAlgorithm(keyType: string, algorithm: string): boolean {
  return keyType === algorithm ||
    (keyType === "ssh-rsa" &&
      (algorithm === "rsa-sha2-256" || algorithm === "rsa-sha2-512"));
}

/** RFC 4252 section 7 and OpenSSH PROTOCOL section 2.5. */
export function parseSshUserauthPreimage(
  data: Uint8Array,
  expectedKey: Uint8Array,
): { username: string; algorithm: string } {
  try {
    const reader = new SshReader(data);
    const sessionID = reader.string();
    if (sessionID.length < 16 || sessionID.length > 256) {
      throw new Error("Invalid session identifier");
    }
    if (reader.take(1)[0] !== 50) throw new Error("Expected USERAUTH_REQUEST");
    const user = reader.string();
    if (
      !user.length || user.length > 128 || user.some((c) => c < 32 || c > 126)
    ) {
      throw new Error("Invalid username");
    }
    const username = sshText.decode(user);
    if (sshText.decode(reader.string()) !== "ssh-connection") {
      throw new Error("Expected ssh-connection service");
    }
    const method = sshText.decode(reader.string());
    if (method !== "publickey" && method !== hostboundMethod) {
      throw new Error("Expected publickey authentication");
    }
    if (reader.take(1)[0] !== 1) throw new Error("Expected a signed request");
    const algorithm = sshText.decode(reader.string());
    if (!matchesUserauthAlgorithm(signingKeyType(expectedKey), algorithm)) {
      throw new Error("Invalid key algorithm");
    }
    const key = reader.string();
    if (
      key.length !== expectedKey.length ||
      key.some((c, i) => c !== expectedKey[i])
    ) {
      throw new Error("Wrong public key");
    }
    if (method === hostboundMethod) validateSshHostKey(reader.string());
    reader.finish();
    return { username, algorithm };
  } catch (cause) {
    throw new Error(
      `Invalid SSH userauth preimage: ${
        cause instanceof Error ? cause.message : cause
      }`,
      { cause },
    );
  }
}
