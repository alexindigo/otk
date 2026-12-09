// SPDX-License-Identifier: LGPL-3.0-only
import { isCreatedSessionCompletion } from "../features/created-session-commands.ts";
import { matchesLocalCommand } from "./durable-repository.ts";
import type {
  RegisteredRpcExecutionPolicy,
  RpcExecutionPolicy,
} from "./types.ts";

/** Worker compatibility follows the execution class, not a receipt-only opt-in. */
export function resolveExecutionPolicy<P, R>(
  method: string,
  policy: RpcExecutionPolicy<P, R>,
): RegisteredRpcExecutionPolicy<P, R> {
  const { durable: command, ...execution } = policy;
  if (execution.kind === "read" || execution.kind === "lease") {
    return { ...execution, durability: { kind: "volatile" } };
  }
  const native = execution.kind === "native";
  if (
    command !== undefined && matchesLocalCommand(method, command) &&
    isCreatedSessionCompletion(command) === native
  ) {
    return { ...execution, durability: { kind: "named-completion", command } };
  }
  if (native && command !== undefined) {
    throw new TypeError(`${command} is not a native completion for ${method}`);
  }
  return {
    ...execution,
    durability: { kind: native ? "receipt-fenced" : "unsupported" },
  };
}
