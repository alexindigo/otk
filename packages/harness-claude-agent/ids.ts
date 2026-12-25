// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";

const prefix = "clav1-";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shape = new RegExp(
  `^${prefix}([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:_([A-Za-z0-9_-]+))?$`,
);

/** A Claude session, or a subagent inside one. */
export interface NativeID {
  session: string;
  agent?: string;
}

function invalid(): never {
  throw new AdapterFailure("params", "Expected a Claude Code session ID");
}

export function isSessionID(id: string): id is SessionID {
  return shape.test(id);
}

export function encodeID(session: string, agent?: string): SessionID {
  const id = prefix + session + (agent === undefined ? "" : `_${agent}`);
  return isSessionID(id) ? id : invalid();
}

export function decodeID(id: string): NativeID {
  const [, session, agent] = shape.exec(id) ?? invalid();
  return { session, ...(agent !== undefined && { agent }) };
}

export function isUUID(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

/** The UUID a prompt gets in the transcript. It follows from OTK's own
 * correlation, so the prompt can be found again after a restart. */
export async function promptUUID(correlation: string): Promise<string> {
  if (isUUID(correlation)) return correlation;
  const hash = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`otk:claude:prompt:${correlation}`),
    ),
  ).subarray(0, 16);
  hash[6] = hash[6] & 0x0f | 0x40;
  hash[8] = hash[8] & 0x3f | 0x80;
  const hex = hash.toHex();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
