// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "@otk/contract";
import { CodexError } from "./rpc.ts";

export class AdapterFailure extends Error implements ContractFailure {
  constructor(
    readonly code: string,
    readonly text: string,
    readonly outcome: ContractFailure["outcome"] = "rejected",
    readonly facts?: ContractFailure["facts"],
  ) {
    super(text);
  }
}

export function sessionMissing(): AdapterFailure {
  return new AdapterFailure(
    "session",
    "That session is no longer available.",
    "rejected",
    { sessionAbsent: true },
  );
}

/** Codex has one error code for every refusal; only its text tells them apart. */
export function isThreadMissing(error: unknown): boolean {
  return error instanceof CodexError &&
    /^(?:thread not loaded|thread not found|no rollout found)/i.test(
      error.detail,
    );
}

export function isArchived(error: unknown): boolean {
  return error instanceof CodexError && /\bis archived\b/.test(error.detail);
}

/** Codex shares history between a thread and its forks. */
export function isForked(error: unknown): boolean {
  return error instanceof CodexError &&
    /forked history still references/.test(error.detail);
}

/** The turn to steer or interrupt had already ended. */
export function isTurnOver(error: unknown): boolean {
  return error instanceof CodexError &&
    /^(?:no active turn|expected active turn)/i.test(error.detail);
}

/** `dispatched`: Codex may have acted on the request before it failed. */
export function nativeFailure(
  error: unknown,
  dispatched: boolean,
): AdapterFailure {
  if (error instanceof AdapterFailure) return error;
  if (error instanceof CodexError) {
    // Codex answered, so the outcome is known.
    return new AdapterFailure(
      "native.rejected",
      "Codex refused the request.",
    );
  }
  return dispatched
    ? new AdapterFailure(
      "native.unknown",
      "Codex did not confirm the request.",
      "unknown",
    )
    : new AdapterFailure(
      "native.unavailable",
      "Codex is unavailable.",
      "unavailable",
    );
}
