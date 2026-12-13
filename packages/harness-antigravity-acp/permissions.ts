// SPDX-License-Identifier: LGPL-3.0-only
import type { ApprovalOptionFact, RequestFact } from "@otk/contract";
import { expectObject, expectText, text } from "./acp.ts";
import { AcpError } from "./rpc.ts";

export function offeredOptions(raw: unknown): ApprovalOptionFact[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new AcpError(-32602);
  const seen = new Set<string>();
  return raw.map(function option(value) {
    const { optionId, name, kind } = expectObject(value);
    const id = expectText(optionId), label = expectText(name);
    if (
      !id || !label || seen.has(id) || typeof kind !== "string" || !kind
    ) {
      throw new AcpError(-32602);
    }
    seen.add(id);
    return { id, label, kind };
  });
}

export function permissionRequest(
  id: string,
  raw: unknown,
  now: number,
): RequestFact {
  const { toolCall, options } = expectObject(raw);
  const tool = expectObject(toolCall);
  const title = text(tool.title) ?? "Tool permission";
  return {
    id,
    title,
    kind: "permission",
    permissionKind: text(tool.kind) ?? "tool",
    patterns: [],
    alwaysPatterns: [],
    options: offeredOptions(options),
    detail: { kind: "generic", summary: title },
    toolCall: expectText(tool.toolCallId),
    time: now,
  };
}

export function permissionResponse(optionId?: string) {
  return optionId === undefined
    ? { outcome: { outcome: "cancelled" as const } }
    : { outcome: { outcome: "selected" as const, optionId } };
}
