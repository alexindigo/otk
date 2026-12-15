// SPDX-License-Identifier: LGPL-3.0-only
import { assertRejects } from "@std/assert";
import { HarnessError } from "@otk/harness";
import { OperationFailure, StoppedError } from "@otk/protocol";

/** Read callers see the host's projected public reason and recovery. */
export function assertHostedReadRejects(
  read: () => Promise<unknown>,
): Promise<HarnessError> {
  return assertRejects(read, HarnessError);
}

/** The host returns its own classified error after a contract member fails. */
export function assertHostedOperationRejects(
  run: () => Promise<unknown>,
): Promise<OperationFailure> {
  return assertRejects(run, OperationFailure);
}

/** The host-facing startup lifetime retains its stopped verdict. */
export function assertHostedStartupStopped(
  start: () => Promise<unknown>,
): Promise<StoppedError> {
  return assertRejects(start, StoppedError);
}
