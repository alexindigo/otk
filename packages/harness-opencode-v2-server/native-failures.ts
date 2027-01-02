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

export type FailureFacts = NonNullable<PublicFailureFact["facts"]> & {
  sessionAbsent?: true;
  providerLoginRequired?: true;
};
type Outcome = NonNullable<FailureFacts["outcome"]>;

/** A provider's diagnostics can include headers and credentials carried in
 * settings. Only its explicitly redacted reason can leave the adapter. */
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

export class V2FailureCause extends Error {
  constructor(message: string, readonly facts: FailureFacts, cause?: unknown) {
    super(message, { cause });
    if (facts.reason) {
      this.facts = { ...facts, reason: publicFailureReason(facts.reason) };
    }
  }
}

export class V2NativeError extends V2FailureCause implements ContractFailure {
  constructor(
    readonly code: string,
    message: string,
    facts: FailureFacts = { reason: message },
    readonly outcome: Outcome = code === "params" || code === "unsupported"
      ? "rejected"
      : "unavailable",
  ) {
    super(message, facts);
  }

  get text(): string {
    return this.facts.reason ?? "The native operation could not be completed.";
  }
}

/** Only a named native provider failure can request provider sign-in. */
function providerLoginRequired(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const value = cause as { _tag?: string; detail?: { kind?: string } };
  return value.detail?.kind === "ProviderAuthError" ||
    value._tag === "ProviderAuthError";
}

/** The diagnostic cause is private. Preserve safe native facts and the
 * diagnostic identity when the same operation crosses internal layers. */
export class V2OperationFailure extends Error implements ContractFailure {
  readonly diagnosticID: string;
  readonly facts: FailureFacts | undefined;

  constructor(
    readonly outcome: Outcome,
    readonly code: string,
    cause: unknown,
    facts: FailureFacts | undefined =
      cause instanceof V2FailureCause || cause instanceof V2OperationFailure
        ? cause.facts
        : undefined,
    diagnosticID?: string,
  ) {
    super("The operation has not completed", { cause });
    this.facts = outcome === "rejected" && providerLoginRequired(cause)
      ? { ...facts, providerLoginRequired: true }
      : facts;
    this.diagnosticID = diagnosticID ??
      (cause instanceof V2OperationFailure
        ? cause.diagnosticID
        : crypto.randomUUID());
  }

  get text(): string {
    return this.facts?.reason ?? this.message;
  }
}

/** HTTP 401 and 403 indicate permanent credential/authorization rejection. */
export function isAuthHttpStatus(status: number): boolean {
  return status === 401 || status === 403;
}

/** Only an exact native missing-session verdict carries this contract fact. */
export function isSessionNotFound(failure: unknown): boolean {
  return failure instanceof V2NativeError &&
    failure.outcome === "rejected" && failure.code === "session" &&
    failure.facts.sessionAbsent === true;
}
