// SPDX-License-Identifier: LGPL-3.0-only
import type { PartFact, ToolCallFact } from "@otk/contract";

const forwardedCall =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

export function childCall(
  toolCallId: string,
  sessionNativeId: string,
): { childId: string; innerId: string } | undefined {
  const match = forwardedCall.exec(toolCallId);
  if (!match) return;
  const childId = match[1].toLowerCase();
  if (childId === sessionNativeId.toLowerCase()) return;
  return { childId, innerId: match[2] };
}

export function forwardedToolPart(
  childId: string,
  child: ToolCallFact,
  parts: readonly PartFact[],
): PartFact {
  const id = `acp:child:${childId}`;
  const prior = parts.find((part) => part.id === id)?.call;
  const children = prior?.children?.slice() ?? [];
  const index = children.findIndex((call) => call.callID === child.callID);
  if (index === -1) children.push(child);
  else children[index] = child;
  return {
    kind: "tool",
    id,
    call: {
      kind: "task",
      callID: id,
      name: "Subagent",
      title: "Subagent",
      status: "running",
      time: {},
      children,
    },
  };
}
