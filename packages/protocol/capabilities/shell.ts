// SPDX-License-Identifier: LGPL-3.0-only
import type { ShellInput, SubmissionReceipt } from "../rpc.ts";
import type { OperationContext } from "../requests.ts";
export interface ShellCapability {
  shell(
    input: ShellInput,
    operation?: OperationContext,
  ): Promise<SubmissionReceipt>;
}
export interface ShellCapabilities {
  shell: ShellCapability;
  "shell.terminate": {
    terminate(
      sessionID: string,
      shellID: string,
      operation?: OperationContext,
    ): Promise<void>;
    /** A read-only recovery witness. Only an exact, authoritative miss is absent. */
    lookupOwner?(
      sessionID: string,
      shellID: string,
      signal: AbortSignal,
    ): Promise<"absent" | "present" | "ambiguous">;
  };
}
export const legacyShellCapabilities: readonly (keyof ShellCapabilities)[] = [
  "shell",
];
