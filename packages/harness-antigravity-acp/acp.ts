// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "@otk/contract";
import { AcpError } from "./rpc.ts";

export class AdapterFailure extends Error implements ContractFailure {
  constructor(
    readonly code: string,
    readonly text: string,
    readonly outcome: ContractFailure["outcome"] = "rejected",
    readonly facts?: ContractFailure["facts"],
  ) {
    super(text);
  }
}

export type ObjectValue = Record<string, unknown>;
export const initialize = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
};

export function requestBudget(
  method: string,
  requestms: number,
  coldms: number,
): number {
  switch (method) {
    case "initialize":
    case "session/new":
    case "session/resume":
    case "session/load":
      return coldms;
    default:
      return requestms;
  }
}

export function object(value: unknown): ObjectValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as ObjectValue;
  }
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function expectObject(value: unknown): ObjectValue {
  const result = object(value);
  if (!result) throw new Error("Invalid ACP object");
  return result;
}

export function expectText(value: unknown): string {
  const result = text(value);
  if (!result) throw new Error("Missing ACP text field");
  return result;
}

export function agentCapabilities(value: unknown) {
  const result = expectObject(value);
  if (result.protocolVersion !== initialize.protocolVersion) {
    throw new AdapterFailure("version", "Antigravity did not negotiate ACP v1");
  }
  const agent = object(result.agentCapabilities);
  const sessions = object(agent?.sessionCapabilities);
  const prompts = object(agent?.promptCapabilities);
  const info = object(result.agentInfo);
  return {
    version: text(info?.version) ?? "unknown",
    list: !!object(sessions?.list),
    load: agent?.loadSession === true,
    resume: !!object(sessions?.resume),
    close: !!object(sessions?.close),
    image: prompts?.image === true,
  };
}

export const PROVIDER_AUTH_PROBLEM: ContractFailure = {
  outcome: "unavailable",
  code: "provider-auth",
  text: "Sign in to Antigravity in Settings > Providers",
};

export function isProviderAuthError(error: unknown): boolean {
  return (error instanceof AcpError && error.code === -32000) ||
    (error instanceof AdapterFailure && error.code === "provider-auth");
}

export function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof AcpError && error.code === -32002;
}

export function nativeFailure(
  error: unknown,
  dispatched: boolean,
): AdapterFailure {
  if (error instanceof AdapterFailure) return error;
  if (error instanceof AcpError && error.code === -32000) {
    return new AdapterFailure("provider-auth", PROVIDER_AUTH_PROBLEM.text);
  }
  if (
    error instanceof AcpError && [-32601, -32602, -32002].includes(error.code)
  ) {
    return new AdapterFailure(
      "native.rejected",
      "The agent refused the request.",
    );
  }
  return dispatched
    ? new AdapterFailure(
      "native.unknown",
      "The agent did not confirm the request.",
      "unknown",
    )
    : new AdapterFailure(
      "native.unavailable",
      "The agent is unavailable.",
      "unavailable",
    );
}
