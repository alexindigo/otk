// SPDX-License-Identifier: LGPL-3.0-only
import type { ToolCall } from "@otk/protocol";

interface ToolFailureEvidence {
  kind: "result" | "error" | "denied" | "exit";
  message: string;
}

/** Neutral failure evidence only; native metadata interpretation stays in adapters. */
export function toolFailureEvidence(
  call: ToolCall,
): ToolFailureEvidence | undefined {
  if (call.failure) {
    return { kind: "result", message: call.failure.message || "Failed" };
  }
  if (call.status === "error") {
    return { kind: "error", message: call.error || "Failed" };
  }
  if (call.status === "denied") {
    return { kind: "denied", message: call.error || "Denied" };
  }
  if (
    call.tool === "bash" && call.exitCode !== undefined && call.exitCode !== 0
  ) {
    return { kind: "exit", message: `Exited with code ${call.exitCode}` };
  }
}

export function toolFailure(call: ToolCall): string | undefined {
  return toolFailureEvidence(call)?.message;
}
