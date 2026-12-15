// SPDX-License-Identifier: LGPL-3.0-only
import { type SessionID, sessionIDQualifier } from "@otk/contract";
import { NativeError as HarnessError } from "./native-failures.ts";

const qualified = new RegExp(`^${sessionIDQualifier}[A-Za-z0-9_-]+$`);
const prefix = "opcv1-";

function owns(id: string): boolean {
  return typeof id === "string" && id.startsWith(prefix) && qualified.test(id);
}

/** The only opencode-v1 session codec. Legacy conversion is upgrade-only. */
export const opencodeV1SessionID: {
  owns(otk: string): boolean;
  encode(native: string): SessionID;
  decode(otk: string): string;
  legacy(value: string): string;
} = {
  owns,
  encode(native: string): SessionID {
    if (
      typeof native !== "string" || !/^[A-Za-z0-9_-]+$/.test(native) ||
      qualified.test(native)
    ) {
      throw new HarnessError(
        "params",
        "Expected a native opencode-v1 session ID",
      );
    }
    return `${prefix}${native}` as SessionID;
  },
  decode(otk: string): string {
    if (!owns(otk)) {
      throw new HarnessError("params", "Expected an opencode-v1 session ID");
    }
    return otk.slice(prefix.length);
  },
  legacy(value: string): string {
    if (typeof value === "string" && qualified.test(value)) return value;
    return /^ses_[A-Za-z0-9_-]+$/.test(value)
      ? opencodeV1SessionID.encode(value)
      : value;
  },
};
