// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { CheckpointInput, ContractFailure } from "@otk/contract";
import { canonicalRequest } from "@otk/protocol";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "contract.checkpoint": CheckpointInput;
  }
}

export const contractCheckpointKind = "contract.checkpoint" as const;
const checkpointLimit = 16 * 1024;

/** Persist a detached JSON value; neither the tag nor the payload is interpreted. */
export function decodeContractCheckpoint(value: unknown): CheckpointInput {
  if (
    typeof value !== "object" || value === null || !("kind" in value) ||
    typeof value.kind !== "string" || !("data" in value)
  ) throw new TypeError("Invalid contract checkpoint envelope");
  const encoded = canonicalRequest({ kind: value.kind, data: value.data });
  if (new TextEncoder().encode(encoded).byteLength > checkpointLimit) {
    throw new RangeError("Contract checkpoint exceeds 16 KiB");
  }
  const data: unknown = parseJson(encoded);
  // The JSON encoder above contains exactly these keys and validates all values.
  if (typeof data !== "object" || data === null || !("data" in data)) {
    throw new TypeError("Invalid encoded contract checkpoint");
  }
  return { kind: value.kind, data: data.data };
}

export function encodeContractCheckpoint(
  input: CheckpointInput,
  diagnostic: (failure: ContractFailure) => void,
): { kind: typeof contractCheckpointKind; value: CheckpointInput } {
  try {
    return {
      kind: contractCheckpointKind,
      value: decodeContractCheckpoint(input),
    };
  } catch {
    const failure: ContractFailure = {
      outcome: "rejected",
      code: "checkpoint-invalid",
      text: "Adapter checkpoint must be JSON and at most 16 KiB.",
    };
    diagnostic(failure);
    throw failure;
  }
}
