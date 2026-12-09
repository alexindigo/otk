// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type { ProjectOrderStore, SigningStore } from "@otk/store";
import type { ProgramAckPort } from "../features/programs.ts";
import type { ProgramChanges } from "./program-commands.ts";

/** Apply only after DurableStore advances its acknowledged WAL snapshot. */
export function projectProgramAcks(
  programs: ProgramAckPort,
  order: Pick<ProjectOrderStore, "publishCommitted">,
  signing: Pick<SigningStore, "publishCommitted">,
) {
  return function applyProgramAck(
    { value }: { value: ProgramChanges },
  ): undefined {
    for (const change of value.order) order.publishCommitted(change);
    if (value.execution) programs.policies.publishCommitted();
    if (value.signing) signing.publishCommitted();
    for (const change of value.programs) programs.publishCommitted(change);
    if (
      value.topologyUser !== undefined &&
      !value.programs.some(({ user }) => user === value.topologyUser)
    ) {
      programs.publishCommitted({ user: value.topologyUser });
    }
    return undefined;
  };
}

/** Preserve the legacy scope error without recasting storage/unknown outcomes. */
export async function acknowledgedExecution(
  result: Promise<unknown>,
): Promise<void> {
  try {
    await result;
  } catch (error) {
    if (
      error instanceof Error && error.name === "WriterRejected" &&
      error.cause === undefined &&
      (error.message === "Unknown program" ||
        error.message === "Unknown project")
    ) {
      throw new HarnessError("params", error.message);
    }
    throw error;
  }
}
