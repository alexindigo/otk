// SPDX-License-Identifier: LGPL-3.0-only
import { isSessionID } from "@otk/protocol";
import { HarnessError } from "@otk/harness";

const code = "opcv1";
const prefix = `${code}-`;
const owns = (id: string): boolean => isSessionID(id) && id.startsWith(prefix);

/** The only opencode-v1 session codec. Legacy conversion is upgrade-only. */
export const opencodeV1SessionID: {
  readonly code: string;
  owns(otk: string): boolean;
  encode(native: string): string;
  decode(otk: string): string;
  legacy(value: string): string;
} = {
  code,
  owns,
  encode(native: string): string {
    if (
      typeof native !== "string" || !/^[A-Za-z0-9_-]+$/.test(native) ||
      isSessionID(native)
    ) {
      throw new HarnessError(
        "params",
        "Expected a native opencode-v1 session ID",
      );
    }
    return `${prefix}${native}`;
  },
  decode(otk: string): string {
    if (!owns(otk)) {
      throw new HarnessError("params", "Expected an opencode-v1 session ID");
    }
    return otk.slice(prefix.length);
  },
  legacy(value: string): string {
    if (isSessionID(value)) return value;
    return /^ses_[A-Za-z0-9_-]+$/.test(value)
      ? opencodeV1SessionID.encode(value)
      : value;
  },
};
