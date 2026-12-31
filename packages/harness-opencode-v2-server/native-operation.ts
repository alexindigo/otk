// SPDX-License-Identifier: LGPL-3.0-only
import type { PublicFailureFact, SessionFact } from "@otk/contract";
import { publicFailureReason, V2OperationFailure } from "./native-failures.ts";

export type RequestOrigin = Exclude<
  NonNullable<NonNullable<PublicFailureFact["facts"]>["origin"]>,
  "session"
>;

/** Native work borrows the host's cancellation and checkpoints, without a wire request. */
export interface ActionOperation {
  readonly signal: AbortSignal;
  readonly key?: { key: string; origin?: RequestOrigin };
  progress(value: { phase: "running"; code: "prompt-attempted" }): void;
  handoffTiming?(
    stage: "preflightMs" | "selectionMs" | "provenanceMs" | "postMs",
    ms: number,
  ): void;
  /** Lend a freshly acquired scalar to the next host effect fence only. */
  promptSnapshot?(session: SessionFact): Promise<void>;
  beforeEffect(): Promise<void>;
  beforePrompt?(): Promise<void>;
  checkpoint(
    kind: string,
    receipt: { kind: string; value: unknown },
  ): Promise<void>;
  wait?<T>(value: Promise<T>): Promise<T>;
}

/** Only the trusted operation callback can supply an already classified failure. */
export async function awaitOperation<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (
      !error || typeof error !== "object" || !("outcome" in error) ||
      !("code" in error) || typeof error.code !== "string" ||
      !("text" in error) || typeof error.text !== "string" ||
      error instanceof V2OperationFailure
    ) throw error;
    const { outcome, code, text } = error;
    const facts =
      "facts" in error && error.facts && typeof error.facts === "object"
        ? error.facts
        : undefined;
    throw new V2OperationFailure(
      outcome === "rejected" || outcome === "unavailable" ? outcome : "unknown",
      code,
      undefined,
      {
        reason: publicFailureReason(text),
        ...(facts && "status" in facts && typeof facts.status === "number"
          ? { status: facts.status }
          : {}),
        ...(facts && "recovery" in facts && typeof facts.recovery === "string"
          ? { recovery: publicFailureReason(facts.recovery) }
          : {}),
        ...(outcome === "rejected" && code === "session" && facts &&
            "sessionAbsent" in facts && facts.sessionAbsent === true
          ? { sessionAbsent: true }
          : {}),
      },
    );
  }
}

/** Apply the prompt-only fence to dispatch; other native operations keep their own fence. */
export function promptPost<
  T extends Pick<
    ActionOperation,
    "beforeEffect" | "beforePrompt" | "progress"
  >,
>(operation?: T): T | undefined {
  if (!operation) return;
  return {
    ...operation,
    async beforeEffect() {
      await operation.beforeEffect();
      await operation.beforePrompt?.();
      operation.progress({ phase: "running", code: "prompt-attempted" });
    },
  };
}
