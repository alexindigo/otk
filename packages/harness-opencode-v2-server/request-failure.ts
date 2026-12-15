// SPDX-License-Identifier: LGPL-3.0-only
import type { PublicFailureFact as PublicFailure } from "@otk/contract";
import { outcomeTime } from "./native-outcome-time.ts";
import { type FailureFacts, publicFailureReason } from "./native-failures.ts";
import { helperResultFailure } from "./helper-failure.ts";

/** V2 owns both tagged HTTP errors and legacy named errors from config. Raw
 * response/config bodies remain diagnostic, not Source or public record data. */
export function requestFailureFacts(
  raw: unknown,
  status?: number,
  credentials: readonly string[] = [],
): FailureFacts {
  const body = object(raw), data = object(body.data ?? body);
  const kind = text(body.type) ?? text(body._tag) ?? text(body.name) ?? "";
  const lines = [text(raw) ?? text(data.message)];
  if (/ModelNotFound/.test(kind)) {
    lines.push(
      `Model not found: ${text(data.providerID) ?? ""}/${
        text(data.modelID) ?? ""
      }`,
    );
    const suggestions = Array.isArray(data.suggestions)
      ? data.suggestions.filter((value): value is string =>
        typeof value === "string"
      )
      : [];
    if (suggestions.length) {
      lines.push(`Did you mean: ${suggestions.join(", ")}`);
    }
  }
  if (/Config/.test(kind)) {
    if (text(data.path)) lines.push(`Config path: ${data.path}`);
    if (Array.isArray(data.issues)) {
      for (const issue of data.issues) {
        const value = object(issue);
        if (text(value.message)) {
          lines.push(
            `${
              Array.isArray(value.path) && value.path.length
                ? value.path.filter((part): part is string =>
                  typeof part === "string"
                ).join(".") + ": "
                : ""
            }${value.message}`,
          );
        }
      }
    }
  }
  const nativeStatus = typeof data.status === "number"
    ? data.status
    : undefined;
  const httpStatus = status ?? nativeStatus;
  const reason = publicFailureReason(
    lines.filter(Boolean).join("\n") ||
      (status === undefined
        ? "Native operation failed"
        : `Opencode request failed (${status}).`),
    credentials,
  );
  return {
    reason,
    ...(httpStatus === undefined ? {} : { status: httpStatus }),
    ...(kind === "provider.quota" ||
        /usage limit|quota|insufficient.*(credit|balance)|credit.*(exhaust|limit)|billing/i
          .test(reason)
      ? {
        recovery: kind === "provider.quota"
          ? "Check your provider quota or choose another available model, then send a new prompt."
          : "Check your provider credits or usage limits, then retry the task.",
      }
      : {}),
  };
}
/** The producer's error envelope is the cause, not arbitrary result prose. */
export function helperFailure(
  cause: unknown,
  sessionID: string | undefined,
  label: string | undefined,
  recordID: string,
  agent?: string,
): PublicFailure {
  return helperResultFailure(
    requestFailureFacts(cause),
    recordID,
    sessionID,
    label,
    cause,
    agent,
  );
}
/** Scalar terminal acquisition uses the same public native-cause codec as events. */
export function terminalFailure(
  raw: unknown,
  sessionID: string,
  terminal: number,
  label?: string,
): PublicFailure | undefined {
  if (!raw || !terminal) return;
  return {
    code: "session.failure",
    retry: "none",
    diagnosticID: `execution/${sessionID}/${terminal}`,
    facts: {
      actionLabel: "Running session",
      target: { sessionID, label },
      ...requestFailureFacts(raw),
    },
  };
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** V2's retained request owner supplies its normal chronological position. */
export function requestFailureRecord(
  sessionID: string,
  failure: PublicFailure,
  created?: number,
  replyTo?: string,
) {
  const id = `request:failure:${failure.diagnosticID}`;
  const terminal = failure.code === "native.execution";
  failure = {
    ...failure,
    facts: {
      ...failure.facts,
      ...(terminal ? { runVerdict: true as const } : {}),
      record: {
        messageID: id,
        label: failure.facts?.action === "session.prompt" &&
            failure.facts.outcome === "rejected"
          ? "Not sent - see the error above"
          : "See the error above",
      },
    },
  };
  return {
    id,
    sessionID,
    role: "context" as const,
    outcomeTime: outcomeTime({ error: created }),
    ...(replyTo ? { replyTo } : {}),
    ...(terminal
      ? {
        runStatus: {
          state: "failed" as const,
          turnID: replyTo ?? id,
          at: created ?? Date.now(),
          cause: failure.facts?.reason ?? "Native execution failed",
          failure,
        },
      }
      : {}),
    time: { created: created ?? Date.now() },
    parts: [{
      kind: "external" as const,
      id: `${id}:failure`,
      name: "opencode-v2/request-failure",
      failure,
    }],
  };
}
