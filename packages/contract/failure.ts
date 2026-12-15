// SPDX-License-Identifier: LGPL-3.0-only
import type { FailureCode, FailureOutcome } from "./values.ts";

/** Draft 9 A9: safe public failure data; the private cause does not cross.
 * @implementedBy adapter
 */
export interface ContractFailure {
  outcome: FailureOutcome;
  code: FailureCode;
  text: string;
  retry?: boolean;
  facts?: Readonly<Record<string, unknown>>;
}
