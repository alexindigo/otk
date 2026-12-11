// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { AdapterFailure } from "./acp.ts";

const prefix = "agyv1-";
function invalid(): never {
  throw new AdapterFailure("params", "Expected an Antigravity session ID");
}

export const antigravitySessionID: {
  is(id: string): boolean;
  encode(native: string): SessionID;
  decode(id: string): string;
} = {
  is(id: string): boolean {
    return /^agyv1-[A-Za-z0-9_-]+$/.test(id);
  },
  encode(native: string): SessionID {
    if (!native || !native.isWellFormed()) return invalid();
    return (prefix +
      new TextEncoder().encode(native).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      })) as SessionID;
  },
  decode(id: string): string {
    if (!this.is(id)) return invalid();
    try {
      const native = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(
          Uint8Array.fromBase64(id.slice(prefix.length), {
            alphabet: "base64url",
          }),
        );
      if (this.encode(native) === id) return native;
    } catch { /* Reject non-canonical encodings. */ }
    return invalid();
  },
};
