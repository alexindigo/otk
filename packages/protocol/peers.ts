// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { SigningKeyRef } from "./signing.ts";

export const peerVersion = 1;
export const maxPeerMessage = 1024 * 1024;

export interface PeerOffer {
  fingerprint: string;
  publicKey: string;
  label: string;
  online: boolean;
}

export type PeerHello = {
  t: "hello";
  version: typeof peerVersion;
  id: string;
  label: string;
};

export type PeerMessage =
  | PeerHello
  | { t: "offers"; keys: PeerOffer[] }
  | { t: "ping" | "pong"; id: string }
  | { t: "sign"; id: string; key: SigningKeyRef; data: string; flags: number }
  | { t: "signature"; id: string; signature: string | null };

function fields(
  value: unknown,
  ...names: string[]
): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name));
}

function uuid(value: unknown): boolean {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
      .test(value);
}

function fingerprint(value: unknown): boolean {
  return typeof value === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value);
}

function label(value: unknown): boolean {
  return typeof value === "string" && !!value.trim() && value.length <= 4096 &&
    Array.from(value).every((character) =>
      character >= " " && character !== "\x7f"
    );
}

function base64(value: unknown, limit: number): boolean {
  return typeof value === "string" && value.length <= limit &&
    value.length > 0 &&
    value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function keyRef(value: unknown): boolean {
  return fields(value, "holderID", "fingerprint") && uuid(value.holderID) &&
    fingerprint(value.fingerprint);
}

function offer(value: unknown): boolean {
  return fields(value, "fingerprint", "publicKey", "label", "online") &&
    fingerprint(value.fingerprint) && base64(value.publicKey, 16_384) &&
    label(value.label) && typeof value.online === "boolean";
}

function allowedMessage(input: unknown): boolean {
  if (typeof input !== "object" || !input) return false;
  const value = input as Record<string, unknown>;
  switch (value.t) {
    case "hello":
      return fields(value, "t", "version", "id", "label") &&
        value.version === peerVersion && uuid(value.id) && label(value.label);
    case "offers":
      return fields(value, "t", "keys") && Array.isArray(value.keys) &&
        value.keys.length <= 256 && value.keys.every(offer);
    case "ping":
    case "pong":
      return fields(value, "t", "id") && uuid(value.id);
    case "sign":
      return fields(value, "t", "id", "key", "data", "flags") &&
        uuid(value.id) &&
        keyRef(value.key) && base64(value.data, 512) &&
        typeof value.flags === "number" &&
        Number.isInteger(value.flags) && value.flags >= 0 &&
        value.flags <= 0xffff_ffff;
    case "signature":
      return fields(value, "t", "id", "signature") && uuid(value.id) &&
        (value.signature === null || base64(value.signature, 16_384));
    default:
      return false;
  }
}

/** Independent of browser frames and of the carrier. No agent wire messages. */
export function decodePeerMessage(text: string): PeerMessage {
  if (text.length > maxPeerMessage) throw new Error("Peer message too large");
  const value: unknown = parseJson(text);
  if (!allowedMessage(value)) throw new Error("Invalid peer message");
  return value as PeerMessage;
}
