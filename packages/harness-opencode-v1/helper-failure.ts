// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelFact, PublicFailureFact } from "@otk/contract";
type FailureFacts = NonNullable<PublicFailureFact["facts"]>;

/** Only the canonical error from a native helper result, never arbitrary output. */
function unavailableHelperModel(
  cause: unknown,
): ModelFact & { provider: string } | undefined {
  if (cause !== null && typeof cause === "object") {
    const value = cause as Record<string, unknown>;
    if (value.type === "provider.no-route") {
      cause = value.message;
    } else {
      const kind = value.name ?? value._tag;
      const data = (value.data ?? value) as {
        providerID?: unknown;
        modelID?: unknown;
      };
      if (
        kind === "ProviderModelNotFoundError" &&
        typeof data?.providerID === "string" &&
        typeof data?.modelID === "string"
      ) cause = `Model not found: ${data.providerID}/${data.modelID}`;
    }
  }
  if (typeof cause !== "string") return;
  const text = cause.trim();
  const match = /^Model unavailable: ([\w.-]+)\/([\w./:-]+)$/.exec(text) ??
    /^Model not found: ([\w.-]+)\/([\w./:-]+?)(?:\.(?: Did you mean: [\w., /:-]+\?)?)?$/
      .exec(text);
  return match ? { provider: match[1], model: match[2] } : undefined;
}

export function helperResultFailure(
  facts: FailureFacts,
  recordID: string,
  sessionID: string | undefined,
  label: string | undefined,
  cause: unknown,
  agent?: string,
): PublicFailureFact {
  const { reason, status, details } = facts;
  const model = unavailableHelperModel(cause ?? reason);
  return {
    code: "helper.failure",
    retry: "none",
    diagnosticID: `helper/${recordID}`,
    facts: {
      actionLabel: "Running helper",
      target: { sessionID, label },
      reason,
      status,
      details,
      ...(model && { helperStart: { model, agent } }),
    },
  };
}
