// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { encodeBase64Url } from "@std/encoding/base64url";
import { concat, SshReader, sshText } from "./wire.ts";

const curves = {
  "ecdsa-sha2-nistp256": {
    ssh: "nistp256",
    name: "P-256",
    hash: "SHA-256",
    size: 32,
  },
  "ecdsa-sha2-nistp384": {
    ssh: "nistp384",
    name: "P-384",
    hash: "SHA-384",
    size: 48,
  },
  "ecdsa-sha2-nistp521": {
    ssh: "nistp521",
    name: "P-521",
    hash: "SHA-512",
    size: 66,
  },
} as const;

type EcType = keyof typeof curves;
type PublicKey =
  | { type: "ssh-ed25519"; bytes: Uint8Array }
  | { type: "ssh-rsa"; e: Uint8Array; n: Uint8Array }
  | { type: EcType; bytes: Uint8Array };

function isEcType(type: string): type is EcType {
  return Object.hasOwn(curves, type);
}

/** Read a canonical positive SSH mpint as an unsigned integer. */
function positiveInt(reader: SshReader): Uint8Array {
  const field = reader.string();
  if (!field.length || (field[0] & 0x80)) {
    throw new Error("Invalid positive mpint");
  }
  if (field[0] !== 0) return field;
  if (!((field[1] ?? 0) & 0x80)) {
    throw new Error("Non-canonical positive mpint");
  }
  return field.subarray(1);
}

function readPublicKey(blob: Uint8Array): PublicKey {
  const reader = new SshReader(blob);
  const type = sshText.decode(reader.string());
  let key: PublicKey;
  if (type === "ssh-ed25519") {
    const bytes = reader.string();
    if (bytes.length !== 32) throw new Error("Invalid Ed25519 public key size");
    key = { type, bytes };
  } else if (type === "ssh-rsa") {
    key = { type, e: positiveInt(reader), n: positiveInt(reader) };
  } else if (isEcType(type)) {
    const curve = curves[type];
    if (sshText.decode(reader.string()) !== curve.ssh) {
      throw new Error("Wrong ECDSA curve");
    }
    const bytes = reader.string();
    if (bytes[0] !== 4 || bytes.length !== 1 + 2 * curve.size) {
      throw new Error("Invalid ECDSA point encoding");
    }
    key = { type, bytes };
  } else throw new Error("Unsupported signing key type");
  reader.finish();
  return key;
}

export function signingKeyType(blob: Uint8Array): PublicKey["type"] {
  return readPublicKey(blob).type;
}

export async function fingerprint(keyBlob: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(keyBlob));
  return `SHA256:${encodeBase64(hash).replace(/=+$/, "")}`;
}

/** Parse a single-key OpenSSH .pub file and return its SHA256 fingerprint. */
export async function publicKeyFileFingerprint(text: string): Promise<string> {
  if (text.includes("\0")) throw new Error("Invalid SSH public key");
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0) {
    throw new Error("SSH public key file contains no key");
  }
  if (lines.length > 1) {
    throw new Error("SSH public key file contains more than one key");
  }
  const [type, encoded] = lines[0].split(/[ \t]+/);
  if (!type || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error("Invalid SSH public key");
  }
  let blob: Uint8Array;
  try {
    blob = decodeBase64(encoded);
  } catch {
    throw new Error("Invalid SSH public key");
  }
  if (signingKeyType(blob) !== type) {
    throw new Error("SSH public key type mismatch");
  }
  return await fingerprint(blob);
}

function leftPad(bytes: Uint8Array, length: number): Uint8Array<ArrayBuffer> {
  if (!bytes.length || bytes.length > length) {
    throw new Error("Invalid SSH signature size");
  }
  const padded = new Uint8Array(length);
  padded.set(bytes, length - bytes.length);
  return padded;
}

function ecSignature(
  body: Uint8Array,
  length: number,
): Uint8Array<ArrayBuffer> {
  const reader = new SshReader(body);
  const r = leftPad(positiveInt(reader), length);
  const s = leftPad(positiveInt(reader), length);
  reader.finish();
  return concat(r, s);
}

/** Verify an RFC 9987 SIGN_RESPONSE's inner SSH signature blob, not armor. */
export async function verifySshSignature(
  publicKey: Uint8Array,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    const key = readPublicKey(publicKey);
    const reader = new SshReader(signature);
    const type = sshText.decode(reader.string());
    const body = reader.string();
    reader.finish();
    const message = new Uint8Array(data);
    if (key.type === "ssh-rsa") {
      const hash = type === "rsa-sha2-256"
        ? "SHA-256"
        : type === "rsa-sha2-512"
        ? "SHA-512"
        : undefined;
      if (!hash) return false;
      const algorithm = "RSASSA-PKCS1-v1_5";
      const imported = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", e: encodeBase64Url(key.e), n: encodeBase64Url(key.n) },
        { name: algorithm, hash },
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        algorithm,
        imported,
        leftPad(body, key.n.length),
        message,
      );
    }
    if (type !== key.type) return false;
    if (key.type === "ssh-ed25519") {
      if (body.length !== 64) return false;
      const imported = await crypto.subtle.importKey(
        "raw",
        new Uint8Array(key.bytes),
        "Ed25519",
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        "Ed25519",
        imported,
        new Uint8Array(body),
        message,
      );
    }
    const curve = curves[key.type];
    const imported = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(key.bytes),
      { name: "ECDSA", namedCurve: curve.name },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: curve.hash },
      imported,
      ecSignature(body, curve.size),
      message,
    );
  } catch {
    return false;
  }
}
