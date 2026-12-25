// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, CheckInput, CheckResult } from "@otk/contract";
import type { CodexPeer } from "./rpc.ts";
import { object, text } from "./values.ts";

/** Nothing is added to the environment: Codex keeps the user's own setup. */
export const codexArgv: readonly string[] = ["codex", "app-server"];

const initializeParams = {
  clientInfo: { name: "otk", title: "OTK", version: "0.1.0" },
  capabilities: {
    experimentalApi: true,
    requestAttestation: false,
    // Codex then marks approvals only a person may give.
    requiredHumanApproval: true,
  },
};

/** The version in a user agent such as `otk/0.180.0 (Arch Linux; x86_64)`. */
export function agentVersion(userAgent: unknown): string {
  return /^[^/]+\/(\S+)/.exec(text(userAgent) ?? "")?.[1] ?? "unknown";
}

export async function handshake(
  peer: CodexPeer,
  signal: AbortSignal,
): Promise<string> {
  const result = object(
    await peer.call("initialize", initializeParams, signal),
  );
  await peer.notify("initialized");
  return agentVersion(result?.userAgent);
}

export async function checkDependencies(
  { environment }: CheckInput,
  call: Call,
): Promise<CheckResult> {
  const { process } = environment.facets;
  if (!process?.pipe) {
    return { state: "missing", text: "Process execution is unavailable here." };
  }
  try {
    return (await process.which({ name: "codex" }, call)).path
      ? { state: "present" }
      : { state: "missing", text: "codex is not installed here." };
  } catch {
    return { state: "unknown", text: "Could not check for codex." };
  }
}
