// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  PartFact,
  SessionID,
  ToolCallFact,
} from "@otk/contract";
import type { mapMessage, mapPart } from "./map.ts";
import { activityText } from "./records.ts";
import type { RawPart } from "./types.ts";

type MappedMessage = ReturnType<typeof mapMessage>;
type MappedPart = ReturnType<typeof mapPart>;
type MappedToolCall = Extract<MappedPart, { kind: "tool" }>["call"];

function toolFact(call: MappedToolCall): ToolCallFact {
  const {
    tool,
    children,
    childSessionID,
    outputContent,
    outputTruncated,
    progress: _progress,
    ...native
  } = { progress: undefined, outputTruncated: undefined, ...call };
  return {
    ...native,
    kind: tool,
    outputTruncated: typeof outputTruncated === "boolean"
      ? outputTruncated
      : undefined,
    childSessionID: childSessionID as SessionID | undefined,
    children: children?.map(toolFact),
    outputContent: outputContent?.kind === "blocks"
      ? { kind: "blocks", text: call.output }
      : outputContent,
  };
}

export function transcriptPartFact(part: MappedPart, raw?: RawPart): PartFact {
  switch (part.kind) {
    case "text":
    case "reasoning": {
      const { blocks: _blocks, stream: _stream, pending: _pending, ...fact } =
        part;
      return { ...fact, text: raw?.text ?? part.source?.payload };
    }
    case "tool":
      return { ...part, call: toolFact(part.call) };
    case "external": {
      const { activity, failure, ...fact } = part;
      return {
        ...fact,
        publicFailure: failure,
        activity: activity && {
          ...activity,
          body: activityText(activity.body),
          child: activity.child && {
            ...activity.child,
            sessionID: activity.child.sessionID as SessionID,
          },
          entity: activity.entity && {
            ...activity.entity,
            sessionID: activity.entity.sessionID as SessionID | undefined,
          },
          parameters: activity.parameters?.map(function parameter(item) {
            return {
              ...item,
              child: item.child && {
                ...item.child,
                sessionID: item.child.sessionID as SessionID,
              },
              entity: item.entity && {
                ...item.entity,
                sessionID: item.entity.sessionID as SessionID | undefined,
              },
            };
          }),
        },
      };
    }
    default:
      return { ...part };
  }
}

/** Legacy message mappers still serve page reads. Only native facts leave V1. */
export function transcriptMessageFact(
  message: MappedMessage,
  native: readonly RawPart[] = [],
  questions?: MessageFact["questions"],
): MessageFact {
  const { id, role, time, source, sourceOrder } = message;
  const rawParts = new Map(native.map(function rawPart(raw) {
    return [raw.id, raw] as const;
  }));
  const parts = message.parts.map(function partFact(part) {
    return transcriptPartFact(part, rawParts.get(part.id));
  });
  const base = { id, role, time, source, sourceOrder, parts, questions };
  if (role === "user") {
    const { origin, agent, model, variant } = message;
    return { ...base, origin, agent, model, variant };
  }
  const { replyTo, runStatus: status } = message;
  const runStatus: MessageFact["runStatus"] = status && {
    turnID: status.turnID,
    at: status.at,
    state: status.state,
    ...("cause" in status ? { cause: status.cause } : {}),
    ...(status.state === "retrying" ? { attempt: status.attempt } : {}),
  };
  const runFailure = status?.state === "failed" ? status.failure : undefined;
  if (role === "context") {
    return { ...base, replyTo, runStatus, runFailure, revert: message.revert };
  }
  const { agent, model, terminal, tokens, cost, error, interrupted } = message;
  return {
    ...base,
    replyTo,
    runStatus,
    runFailure,
    agent,
    model,
    terminal,
    tokens,
    cost,
    error,
    interrupted,
  };
}
