// SPDX-License-Identifier: LGPL-3.0-only
import {
  errorMessage,
  FailureCause,
  type PublicFailure,
  publicFailureReason,
} from "@otk/protocol";
import type { OperationReport } from "./failure-features.ts";
import { localFailureCause, RequestFailure } from "./failures.ts";

/** The app's own server can receive browser failures even when WS is offline. */
export function reportOperationDiagnostic(
  failure: PublicFailure,
  report: OperationReport,
): void {
  if (
    !globalThis.location || failure.diagnosticSource === "server" ||
    !/^[a-f0-9-]{36}$/.test(failure.diagnosticID)
  ) return;
  const operation = failure.facts?.action ?? failure.facts?.actionLabel ??
    "operation";
  const safe = operation.replace(/[^\w./:@-]+/g, "-").slice(0, 128);
  const cause = localFailureCause(failure) ??
    (report.cause instanceof RequestFailure ? report.cause.cause : undefined);
  const detail = publicFailureReason(
    cause instanceof FailureCause
      ? errorMessage(
        cause.cause ?? cause.facts.details ?? cause.facts.reason ?? cause,
      )
      : cause != null
      ? errorMessage(cause)
      : failure.facts?.reason?.trim() || failure.facts?.details?.trim() ||
        failure.code,
  );
  void fetch(new URL("/api/operation-diagnostic", location.origin), {
    method: "POST",
    keepalive: true,
    credentials: "same-origin",
    headers: {
      "X-OTK-Diagnostic-Id": failure.diagnosticID,
      "X-OTK-Operation": safe || "operation",
      "X-OTK-Diagnostic-Cause": encodeURIComponent(
        [...detail.toWellFormed()].slice(0, 190).join(""),
      ),
    },
  }).catch(() => {/* The local diagnostic remains available if offline. */});
}

/** Scalar Send breadcrumbs. The native message ID joins these to content receipts. */
export function sendDiagnostic(
  stage: "activation" | "admitted" | "refused" | "dispatch" | "receipt",
  fields: {
    activation?: string;
    messageID?: string;
    request?: string;
    state?: string;
  },
): void {
  console.debug(
    "OTK send receipt",
    JSON.stringify({ stage, ...fields, at: Date.now() }),
  );
}

/** Diagnostics must not turn an accepted primary operation into a rejection. */
export function reportDiagnostic(
  report: (error: unknown) => void,
  error: unknown,
): void {
  try {
    report(error);
  } catch (reportError) {
    console.error(
      "Diagnostic reporting failed",
      new AggregateError([
        error,
        reportError,
      ]),
    );
  }
}
