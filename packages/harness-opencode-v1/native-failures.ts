// SPDX-License-Identifier: LGPL-3.0-only
const CORE_PROMPT_PREFLIGHT_CODES = new Set([
  "prompt.branch-held",
  "peer.branch-refused",
  "automation.expired",
]);
/** Core prevented the POST; this is not a native transcript/session failure. */
export function isCorePromptPreflightCode(code: string): boolean {
  return CORE_PROMPT_PREFLIGHT_CODES.has(code);
}
import type { ContractFailure, PublicFailureFact } from "@otk/contract";

export type FailureFacts = NonNullable<PublicFailureFact["facts"]>;
type Outcome = NonNullable<FailureFacts["outcome"]>;

/** Native reasons can include credentials from either settings or headers. */
export function publicFailureReason(
  reason: string,
  credentials: readonly string[] = [],
): string {
  const credentialText =
    /\b(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|api[_-]?key|receipt[_-]?secret|private[_-]?key)["']?\s*[:=]|\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=-]+|-----BEGIN[^\n]*PRIVATE KEY-----/i;
  return credentialText.test(reason) ||
      credentials.some((value) => value && reason.includes(value))
    ? "The native reason contains credential data and is not shown"
    : reason;
}

export class NativeError extends Error implements ContractFailure {
  readonly facts: FailureFacts;

  constructor(
    readonly code: string,
    message: string,
    facts: FailureFacts = { reason: message },
  ) {
    super(message);
    this.facts = facts.reason
      ? { ...facts, reason: publicFailureReason(facts.reason) }
      : facts;
  }

  get outcome(): Outcome {
    return this.code === "params" || this.code === "unsupported"
      ? "rejected"
      : "unavailable";
  }

  get text(): string {
    return this.facts.reason ?? "The native operation could not be completed.";
  }
}

/** Native causes stay with the adapter when the host projects the failure. */
export class NativeOperationFailure extends Error implements ContractFailure {
  readonly diagnosticID: string;

  constructor(
    readonly outcome: Outcome,
    readonly code: string,
    cause: unknown,
    readonly facts: (FailureFacts & { sessionAbsent?: true }) | undefined =
      cause instanceof NativeError || cause instanceof NativeOperationFailure
        ? cause.facts
        : undefined,
    diagnosticID?: string,
  ) {
    super("The operation has not completed", { cause });
    this.diagnosticID = diagnosticID ??
      (cause instanceof NativeOperationFailure
        ? cause.diagnosticID
        : crypto.randomUUID());
  }

  get text(): string {
    return this.facts?.reason ?? this.message;
  }
}

export function errorMessage(value: unknown): string {
  try {
    if (typeof value === "string") return value || "Unknown error";
    if (value === null || value === undefined) return "Unknown error";
    if (typeof value === "object" && "message" in value) {
      const message = value.message;
      if (typeof message === "string" && message) return message;
    }
    const encoded = JSON.stringify(value);
    if (encoded && encoded !== "{}") return encoded;
    const text = String(value);
    return text && text !== "[object Object]" ? text : "Unknown error";
  } catch {
    return "Unknown error";
  }
}
