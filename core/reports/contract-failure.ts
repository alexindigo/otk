// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "@otk/contract";
import {
  HarnessError,
  isSessionNotFound,
  markSessionNotFound,
} from "@otk/harness";
import { OperationFailure, publicFailureReason } from "@otk/protocol";

/** Restore the consumer's internal error at the contract boundary. */
export function hostedFailure(error: unknown): unknown {
  if (
    typeof error !== "object" || error === null || !("outcome" in error) ||
    !("code" in error) || typeof error.code !== "string" ||
    !("text" in error) || typeof error.text !== "string"
  ) return error;
  const { outcome, code, text } = error;
  const facts = "facts" in error && typeof error.facts === "object" &&
      error.facts !== null
    ? error.facts
    : undefined;
  const record = facts && "record" in facts ? facts.record : undefined;
  const publicFacts = {
    reason: text,
    ...(facts && "recovery" in facts && typeof facts.recovery === "string" &&
      { recovery: facts.recovery }),
    ...(facts && "status" in facts && typeof facts.status === "number" &&
      { status: facts.status }),
    ...(typeof record === "object" && record !== null &&
      "messageID" in record &&
      typeof record.messageID === "string" && {
      record: {
        messageID: record.messageID,
        ...("label" in record && typeof record.label === "string" &&
          { label: record.label }),
      },
    }),
  };
  if (
    outcome === "rejected" && code === "session" && facts &&
    "sessionAbsent" in facts && facts.sessionAbsent === true
  ) {
    return markSessionNotFound(new HarnessError("session", text, publicFacts));
  }
  const failure = new OperationFailure(
    outcome === "unavailable" || outcome === "rejected" ? outcome : "unknown",
    code,
    undefined,
    publicFacts,
    "diagnosticID" in error && typeof error.diagnosticID === "string"
      ? error.diagnosticID
      : undefined,
    outcome === "rejected" && facts &&
      "providerLoginRequired" in facts && facts.providerLoginRequired === true
      ? true
      : undefined,
  );
  return outcome === "rejected" && facts &&
      "sessionAbsent" in facts && facts.sessionAbsent === true
    ? markSessionNotFound(failure)
    : failure;
}

/** Operation callbacks expose classified facts and retain their private cause. */
export async function operationResult<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    if (error instanceof OperationFailure || error instanceof HarnessError) {
      const facts = error.facts;
      const absent = isSessionNotFound(error);
      throw {
        outcome: error instanceof OperationFailure
          ? error.outcome
          : absent || error.code === "params" || error.code === "unsupported"
          ? "rejected"
          : "unavailable",
        code: error.code,
        text: publicFailureReason(facts?.reason ?? error.message),
        facts: {
          status: facts?.status,
          recovery: facts?.recovery,
          ...(absent && { sessionAbsent: true }),
        },
      } satisfies ContractFailure;
    }
    throw error;
  }
}
