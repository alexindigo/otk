// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, ContractFailure } from "@otk/contract";
import { parseJson } from "@otk/json";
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

/** Host record storage persists UTF-8 text; decode both JSON text and in-memory objects. */
export function encodeStorageRecord(value: unknown): string {
  return JSON.stringify(value);
}

export function decodeStorageRecord(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return parseJson(raw);
  } catch {
    return undefined;
  }
}
export const initialize = {
  protocolVersion: 1,
  clientInfo: { name: "otk", version: "0.1.0" },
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

function protocolVersion(result: ObjectValue): number {
  const version = result.protocolVersion;
  if (
    typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
  ) {
    throw new AdapterFailure(
      "version",
      "Antigravity returned an invalid ACP protocol version",
    );
  }
  return version;
}

export function logProtocol(result: unknown, context: Pick<Context, "log">) {
  const version = protocolVersion(expectObject(result));
  if (version !== initialize.protocolVersion) {
    context.log({ text: `Negotiated Antigravity ACP protocol v${version}.` });
  }
}

export function agentCapabilities(value: unknown) {
  const result = expectObject(value);
  protocolVersion(result);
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
  return (error instanceof AcpError &&
    (error.code === -32000 || error.kind === "sign-in")) ||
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
  if (error instanceof AcpError && isProviderAuthError(error)) {
    return new AdapterFailure(
      "provider-auth",
      PROVIDER_AUTH_PROBLEM.text,
      error.kind === "sign-in" ? "unavailable" : "rejected",
    );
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
