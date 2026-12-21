// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { ProviderMethodFact } from "@otk/contract";

type ExternalSource = NonNullable<ProviderMethodFact["source"]>;

export interface ClaudeExternalRuntime {
  home?: string;
  status(signal: AbortSignal): Promise<{ code: number; stdout: string }>;
  signIn?: boolean;
}

export function isClaudeExternal(integration: string, method: string): boolean {
  return integration === "claude-agent" && method === "claude-login";
}

export function parseClaudeAuthStatus(
  code: number,
  stdout: string,
): ExternalSource["state"] {
  try {
    const { loggedIn } = parseJson<{ loggedIn?: unknown }>(stdout);
    if (loggedIn === true && code === 0) return "signed-in";
    if (loggedIn === false && (code === 0 || code === 1)) {
      return "sign-in-needed";
    }
  } catch { /* Only a trustworthy structured boolean establishes auth. */ }
  return "unavailable";
}

export async function claudeExternalSource(
  runtime: ClaudeExternalRuntime,
  signal?: AbortSignal,
): Promise<ExternalSource> {
  const container = runtime.home !== undefined;
  const description = container
    ? "Uses Claude Code's own sign-in in this container"
    : "Uses Claude Code on this machine";
  const timeout = AbortSignal.timeout(5_000);
  let code: number | undefined;
  let state: ExternalSource["state"] = "unavailable";
  try {
    const result = await runtime.status(
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    code = result.code;
    state = parseClaudeAuthStatus(code, result.stdout);
  } catch {
    signal?.throwIfAborted();
  }
  if (state === "unavailable") {
    return {
      description,
      state,
      reason: code === 127
        ? "Claude Code was not found on PATH. Install it to use this method."
        : "Claude Code sign-in status could not be checked.",
    };
  }
  return {
    description,
    state,
    ...(runtime.signIn
      ? { signIn: true }
      : state === "sign-in-needed"
      ? { reason: "Run claude auth login --claudeai on this machine." }
      : {}),
  };
}
