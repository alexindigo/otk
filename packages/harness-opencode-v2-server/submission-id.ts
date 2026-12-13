// SPDX-License-Identifier: LGPL-3.0-only
import { keyedNativeID } from "@otk/contract";

/** Contract correlations are opaque. Native inbox, shell and history share a message ID. */
export async function nativeSubmissionID(correlation: string): Promise<string> {
  return correlation.startsWith("msg_")
    ? correlation
    : await keyedNativeID("msg_otk", "otk/submission/v2", correlation);
}
