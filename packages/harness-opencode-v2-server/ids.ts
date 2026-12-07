// SPDX-License-Identifier: LGPL-3.0-only
import { ascendingID, isSessionID } from "@otk/protocol";
import { HarnessError } from "@otk/harness";
export const opencodeV2SessionID: {
  reserve(): string;
  is(id: string): boolean;
  encode(native: string): string;
  decode(id: string): string;
} = {
  reserve() {
    return this.encode(ascendingID("ses"));
  },
  is(id: string): boolean {
    return isSessionID(id) && id.startsWith("opcv2-");
  },
  encode(native: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(native) || isSessionID(native)) {
      throw new HarnessError(
        "params",
        "Expected a native opencode-v2 session ID",
      );
    }
    return `opcv2-${native}`;
  },
  decode(id: string): string {
    if (!isSessionID(id) || !id.startsWith("opcv2-")) {
      throw new HarnessError("params", "Expected an opencode-v2 session ID");
    }
    return id.slice(6);
  },
};

/** Optional native relationships cannot invalidate the record that carries them. */
export function optionalSessionID(native: unknown): string | undefined {
  if (typeof native !== "string") return;
  try {
    return opencodeV2SessionID.encode(native);
  } catch {
    return;
  }
}
