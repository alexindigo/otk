// SPDX-License-Identifier: LGPL-3.0-only
import { V2NativeError as HarnessError } from "./native-failures.ts";
import { sessionIDQualifier } from "@otk/contract";

const qualified = new RegExp(`^${sessionIDQualifier}[A-Za-z0-9_-]+$`);
const prefix = "opcv2-";

function ownsSessionID(id: string): boolean {
  return typeof id === "string" && id.startsWith(prefix) && qualified.test(id);
}

export const opencodeV2SessionID: {
  is(id: string): boolean;
  encode(native: string): string;
  decode(id: string): string;
} = {
  is: ownsSessionID,
  encode(native: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(native) || qualified.test(native)) {
      throw new HarnessError(
        "params",
        "Expected a native opencode-v2 session ID",
      );
    }
    return `${prefix}${native}`;
  },
  decode(id: string): string {
    if (!ownsSessionID(id)) {
      throw new HarnessError("params", "Expected an opencode-v2 session ID");
    }
    return id.slice(prefix.length);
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
