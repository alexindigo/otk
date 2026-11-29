// SPDX-License-Identifier: LGPL-3.0-only
import { isSessionID } from "@otk/protocol";
import { HarnessError } from "@otk/harness";

const owns = (id: string): boolean =>
  isSessionID(id) && id.startsWith("opcv1-");

/** The only opencode-v1 session codec. Legacy conversion is upgrade-only. */
export const opencodeV1SessionID: {
  owns(otk: string): boolean;
  encode(native: string): string;
  decode(otk: string): string;
  legacy(value: string): string;
} = {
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
    return `opcv1-${native}`;
  },
  decode(otk: string): string {
    if (!owns(otk)) {
      throw new HarnessError("params", "Expected an opencode-v1 session ID");
    }
    return otk.slice(6);
  },
  legacy(value: string): string {
    if (isSessionID(value)) return value;
    return /^ses_[A-Za-z0-9_-]+$/.test(value)
      ? opencodeV1SessionID.encode(value)
      : value;
  },
};
