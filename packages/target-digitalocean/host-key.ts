// SPDX-License-Identifier: LGPL-3.0-only
import { encodeBase64 } from "@std/encoding/base64";
import { TargetError } from "@otk/target-contract";
import {
  shellQuote,
  validateSshHost,
  validateSshUser,
  validateWorkspacePath,
} from "@otk/target-ssh-core";
import { validateCloudInitExtra } from "./config.ts";

export interface EphemeralHostKeyPair {
  readonly privateKeyPem: string;
  readonly publicKey: string;
  readonly comment: string;
}

export interface CloudInitInput {
  readonly sshUser: string;
  readonly workspace: string;
  readonly hostKey: EphemeralHostKeyPair;
  readonly cloudInitExtra?: string;
}

const OPENSSH_KEY_MAGIC = new TextEncoder().encode("openssh-key-v1\0");
const ED25519_KEY_TYPE = "ssh-ed25519";
const PEM_WRAP_WIDTH = 70;
const textEncoder = new TextEncoder();

function encodeUint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  view.setUint32(0, value >>> 0, false);
  return out;
}

function encodeSshBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.byteLength);
  out.set(encodeUint32(bytes.byteLength), 0);
  out.set(bytes, 4);
  return out;
}

function encodeSshString(text: string): Uint8Array {
  return encodeSshBytes(textEncoder.encode(text));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function wrapBase64(b64: string, width = PEM_WRAP_WIDTH): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\n");
}

function randomCheckInt(): number {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return new DataView(bytes.buffer).getUint32(0, false);
}

/**
 * Encode raw 32-byte Ed25519 seed and 32-byte public key into OpenSSH
 * `openssh-key-v1` PEM private key and `ssh-ed25519 <base64> <comment>` public key.
 */
export function encodeOpenSshEd25519KeyPair(
  seed: Uint8Array,
  publicKeyRaw: Uint8Array,
  comment = "otk-ephemeral-host",
  checkInt: number = randomCheckInt(),
): EphemeralHostKeyPair {
  if (seed.byteLength !== 32 || publicKeyRaw.byteLength !== 32) {
    throw new TargetError(
      "host_key_generation_failed",
      "Ed25519 seed and public key must each be 32 bytes",
      { status: 500 },
    );
  }
  const cleanComment = comment.replaceAll(/[\r\n\0]/g, "").trim() ||
    "otk-ephemeral-host";

  const pubKeyBlob = concatBytes([
    encodeSshString(ED25519_KEY_TYPE),
    encodeSshBytes(publicKeyRaw),
  ]);

  const seedAndPub = new Uint8Array(64);
  seedAndPub.set(seed, 0);
  seedAndPub.set(publicKeyRaw, 32);

  const checkBytes = encodeUint32(checkInt);
  const privUnpadded = concatBytes([
    checkBytes,
    checkBytes,
    encodeSshString(ED25519_KEY_TYPE),
    encodeSshBytes(publicKeyRaw),
    encodeSshBytes(seedAndPub),
    encodeSshString(cleanComment),
  ]);

  const padLen = (8 - (privUnpadded.byteLength % 8)) % 8;
  const padding = new Uint8Array(padLen);
  for (let i = 0; i < padLen; i++) {
    padding[i] = i + 1;
  }
  const privSection = concatBytes([privUnpadded, padding]);

  const fullKeyBlob = concatBytes([
    OPENSSH_KEY_MAGIC,
    encodeSshString("none"), // ciphername
    encodeSshString("none"), // kdfname
    encodeSshBytes(new Uint8Array(0)), // kdfoptions
    encodeUint32(1), // number of keys
    encodeSshBytes(pubKeyBlob),
    encodeSshBytes(privSection),
  ]);

  const privateKeyPem = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    wrapBase64(encodeBase64(fullKeyBlob)),
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");

  const publicKey = `${ED25519_KEY_TYPE} ${
    encodeBase64(pubKeyBlob)
  } ${cleanComment}`;
  return { privateKeyPem, publicKey, comment: cleanComment };
}

/** Extract the 32-byte Ed25519 seed from a WebCrypto PKCS#8 DER export (RFC 8410). */
export function extractEd25519SeedFromPkcs8(pkcs8: Uint8Array): Uint8Array {
  // RFC 8410 Ed25519 PKCS#8 ends with OCTET STRING (0x04 0x20) + 32-byte seed.
  if (
    pkcs8.byteLength < 34 ||
    pkcs8[pkcs8.byteLength - 34] !== 0x04 ||
    pkcs8[pkcs8.byteLength - 33] !== 0x20
  ) {
    throw new TargetError(
      "host_key_generation_failed",
      "Unexpected Ed25519 PKCS#8 key encoding",
      { status: 500 },
    );
  }
  return pkcs8.slice(pkcs8.byteLength - 32);
}

/** Generate an ephemeral OpenSSH Ed25519 SSH host keypair on the OTK host. */
export async function generateEphemeralEd25519HostKey(
  comment = "otk-ephemeral-host",
): Promise<EphemeralHostKeyPair> {
  const generated = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in generated) || !("publicKey" in generated)) {
    throw new TargetError(
      "host_key_generation_failed",
      "WebCrypto Ed25519 did not return a key pair",
      { status: 500 },
    );
  }
  const [rawPub, pkcs8Priv] = await Promise.all([
    crypto.subtle.exportKey("raw", generated.publicKey),
    crypto.subtle.exportKey("pkcs8", generated.privateKey),
  ]);
  const seed = extractEd25519SeedFromPkcs8(new Uint8Array(pkcs8Priv));
  const pub = new Uint8Array(rawPub);
  return encodeOpenSshEd25519KeyPair(seed, pub, comment);
}

/** Format a single OpenSSH `known_hosts` entry for pre-pinning before first SSH connect. */
export function formatKnownHostsLine(
  host: string,
  publicKey: string,
  port?: number,
): string {
  const validHost = validateSshHost(host.trim());
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2 || !parts[0].startsWith("ssh-")) {
    throw new TargetError(
      "invalid_host_key",
      "Public host key must be in OpenSSH format ('ssh-ed25519 <base64>')",
      { status: 400 },
    );
  }
  const hostToken = port !== undefined && port !== 22
    ? `[${validHost}]:${port}`
    : validHost;
  return `${hostToken} ${parts[0]} ${parts[1]}\n`;
}

/**
 * Split optional extra cloud-init YAML into any top-level `runcmd:` entries
 * (so we merge rather than emit duplicate YAML keys) and remaining YAML blocks.
 */
function splitCloudInitExtra(extra: string): {
  readonly extraRunCmdLines: readonly string[];
  readonly remainingLines: readonly string[];
} {
  const rawLines = extra.replace(/\r\n/g, "\n").split("\n");
  // Strip optional leading `#cloud-config` header line.
  const lines = rawLines[0]?.trim() === "#cloud-config"
    ? rawLines.slice(1)
    : rawLines;

  const extraRunCmdLines: string[] = [];
  const remainingLines: string[] = [];
  let inRunCmd = false;

  for (const line of lines) {
    if (!inRunCmd) {
      if (/^runcmd\s*:\s*$/.test(line)) {
        inRunCmd = true;
        continue;
      }
      remainingLines.push(line);
      continue;
    }
    // Exit top-level `runcmd:` when another unindented non-blank, non-comment key begins.
    if (line.length > 0 && !/^\s/.test(line) && !line.startsWith("#")) {
      inRunCmd = false;
      remainingLines.push(line);
      continue;
    }
    if (line.trim().length > 0) {
      extraRunCmdLines.push(line.startsWith("  ") ? line : `  ${line.trim()}`);
    }
  }

  return { extraRunCmdLines, remainingLines };
}

/**
 * Build `#cloud-config` user_data injecting the OTK-generated Ed25519 host keypair
 * (`ssh_keys`) and creating the disk-backed `workspace` and `workspace/tmp` owned by
 * `sshUser` (`runcmd`).
 */
export function buildCloudInitUserData(input: CloudInitInput): string {
  const sshUser = validateSshUser(input.sshUser);
  const workspace = validateWorkspacePath(input.workspace);
  const extra = validateCloudInitExtra(input.cloudInitExtra);

  const privateLines = input.hostKey.privateKeyPem
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split("\n");
  if (
    privateLines.length < 3 ||
    privateLines[0] !== "-----BEGIN OPENSSH PRIVATE KEY-----"
  ) {
    throw new TargetError(
      "invalid_host_key",
      "Host private key must be in OpenSSH PEM format",
      { status: 500 },
    );
  }

  const workspaceTmp = `${workspace}/tmp`;
  const setupCmd = [
    `mkdir -p -- ${shellQuote(workspace)} ${shellQuote(workspaceTmp)}`,
    `chown -R "$(id -u -- ${shellQuote(sshUser)}):$(id -g -- ${
      shellQuote(sshUser)
    })" -- ${shellQuote(workspace)}`,
  ].join(" && ");

  const yaml: string[] = [
    "#cloud-config",
    "ssh_keys:",
    "  ed25519_private: |",
    ...privateLines.map((line) => `    ${line}`),
    `  ed25519_public: ${JSON.stringify(input.hostKey.publicKey.trim())}`,
    "runcmd:",
    `  - ${JSON.stringify(setupCmd)}`,
  ];

  if (extra) {
    const { extraRunCmdLines, remainingLines } = splitCloudInitExtra(extra);
    yaml.push(...extraRunCmdLines);
    const trimmedRemaining = remainingLines.join("\n").trim();
    if (trimmedRemaining) {
      yaml.push(trimmedRemaining);
    }
  }

  return yaml.join("\n") + "\n";
}
