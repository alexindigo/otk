// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";

/** A consumer read can display its public reason without exposing a private cause. */
export function publicReadFailure(error: unknown): unknown {
  if (error instanceof OperationFailure && error.facts?.reason) {
    return new HarnessError(error.code, error.facts.reason, error.facts);
  }
  return error;
}
