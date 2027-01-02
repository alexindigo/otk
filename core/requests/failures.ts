// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DiagnosticSink,
  errorMessage,
  FailureCause,
  type FailureFacts,
  OperationFailure,
  operationFailureDetail,
  type PublicFailure,
  publicFailureReason,
  REQUEST_WINDOW_EXPIRED_FACTS,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import { sqliteBusyError, storageProblem } from "@otk/store";

export function operationDiagnostic(
  sink: DiagnosticSink,
  operation: string,
  id: string,
  cause: unknown,
): void {
  const underlying = cause instanceof OperationFailure
    ? cause.cause ?? cause.facts?.details ?? cause.facts?.reason ?? cause.code
    : cause instanceof ExecutionFailure
    ? cause.cause ?? cause.failure.facts?.details ??
      cause.failure.facts?.reason ?? cause.failure.code
    : cause instanceof FailureCause
    ? cause.cause ?? cause
    : cause instanceof HarnessError
    ? cause.cause ?? cause
    : cause;
  const line = (value: string) =>
    // deno-lint-ignore no-control-regex
    value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
  // Log the occurrence, not the Error object. Two operations may have failed
  // with the same Error and each receipt needs its own searchable ID.
  sink(
    "warn",
    `operation ${line(operation)} ${id}: ${
      line(publicFailureReason(errorMessage(underlying)))
    }`,
  );
}

export function storageFailure(
  problem: "full" | "io",
  diagnosticID: string = crypto.randomUUID(),
): PublicFailure {
  return {
    code: `storage.${problem}`,
    retry: "same-intent",
    diagnosticID,
    facts: {
      actionLabel: "Saving changes",
      reason: problem === "full"
        ? "Storage is full: OTK can't save changes. Free disk space; OTK resumes automatically."
        : "Storage is unavailable: OTK can't save changes. Restore disk access; OTK resumes automatically.",
    },
  };
}
export function storageBusyFailure(
  diagnosticID: string = crypto.randomUUID(),
): PublicFailure {
  return {
    code: "storage.busy",
    retry: "same-intent",
    diagnosticID,
    facts: {
      outcome: "unavailable",
      reason: "Local storage is temporarily busy. Try again shortly.",
    },
  };
}

/** Explicit semantic failures only; arbitrary exceptions remain diagnostic causes. */
export class ExecutionFailure extends Error {
  constructor(
    readonly failure: Omit<PublicFailure, "diagnosticID">,
    cause?: unknown,
  ) {
    super(
      failure.code === "request.expired"
        ? "Request window expired"
        : "Request rejected",
      { cause },
    );
    if (failure.code === "request.expired") {
      this.failure = {
        ...failure,
        facts: {
          ...REQUEST_WINDOW_EXPIRED_FACTS,
          ...failure.facts,
        },
      };
    }
  }
}
export function publicFailure(
  cause: unknown,
  report: (id: string, cause: unknown) => void,
  context?: FailureFacts,
): PublicFailure {
  const diagnosticID = cause instanceof OperationFailure
    ? cause.diagnosticID
    : crypto.randomUUID();
  try {
    report(diagnosticID, cause);
  } catch { /* Diagnostics cannot change an outcome. */ }
  const problem = storageProblem(cause);
  if (problem) {
    const failure = storageFailure(problem, diagnosticID);
    return {
      ...failure,
      diagnosticSource: "server",
      facts: {
        ...context,
        ...failure.facts,
        details: operationFailureDetail(failure),
      },
    };
  }
  const semantic = cause instanceof ExecutionFailure ||
    cause instanceof HarnessError || cause instanceof OperationFailure;
  if (!semantic && sqliteBusyError(cause)) {
    const busy = storageBusyFailure(diagnosticID);
    return {
      ...busy,
      diagnosticSource: "server",
      facts: {
        ...context,
        ...(cause instanceof FailureCause ? cause.facts : undefined),
        ...busy.facts,
        details: operationFailureDetail(busy),
      },
    };
  }
  const failure: PublicFailure = {
    ...(cause instanceof ExecutionFailure
      ? cause.failure
      : cause instanceof HarnessError
      ? {
        code: cause.code === "method" || cause.code === "params"
          ? `request.${cause.code}`
          : cause.code,
        retry: "new-intent" as const,
      }
      : cause instanceof OperationFailure
      ? {
        code: cause.code,
        retry: cause.outcome === "unknown"
          ? "none" as const
          : cause.outcome === "unavailable"
          ? "same-intent" as const
          : "new-intent" as const,
      }
      : { code: "action.rejected", retry: "new-intent" as const }),
    diagnosticID,
    diagnosticSource: "server",
    facts: {
      ...context,
      ...(cause instanceof ExecutionFailure
        ? cause.failure.facts
        : cause instanceof OperationFailure || cause instanceof FailureCause
        ? cause.facts
        : undefined),
      ...(cause instanceof OperationFailure ? { outcome: cause.outcome } : {}),
      ...(cause instanceof HarnessError &&
          (cause.code === "method" || cause.code === "params" ||
            cause.code === "capability")
        ? { outcome: "rejected" as const }
        : {}),
    },
  };
  return {
    ...failure,
    facts: { ...failure.facts, details: operationFailureDetail(failure) },
  };
}
