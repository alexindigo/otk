// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  PartFact,
  SessionID,
  ToolCallFact,
  TranscriptReport,
} from "@otk/contract";
import type { mapMessage, mapPart } from "./map.ts";
import { activityText } from "./records.ts";
import { taskEnvelope } from "./tool-results.ts";
import type { RawPart } from "./types.ts";

type MappedMessage = ReturnType<typeof mapMessage>;
type MappedPart = ReturnType<typeof mapPart>;
type MappedToolCall = Extract<MappedPart, { kind: "tool" }>["call"];

export function messageChange(
  message: MappedMessage,
  native?: readonly RawPart[],
): Omit<TranscriptReport, "stream" | "session"> {
  return { upsert: { messages: [transcriptMessageFact(message, native)] } };
}

export function partChange(
  message: string,
  mapped: MappedPart,
  raw?: RawPart,
  lastOutput?: number,
): Omit<TranscriptReport, "stream" | "session"> {
  const part = transcriptPartFact(mapped, raw);
  return {
    upsert: { parts: [{ message, part }] },
    ...(lastOutput !== undefined && { clocks: [{ message, lastOutput }] }),
    ...((part.kind === "text" || part.kind === "reasoning") && raw &&
        raw.time?.start === undefined && raw.text !== undefined
      ? {
        final: [{
          key: { message, part: part.id },
          text: raw.text,
          kind: part.kind,
        }],
      }
      : {}),
  };
}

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
  // The structured task result omits the envelope; exact source retains it.
  const task = call.output !== undefined && tool === "task"
    ? taskEnvelope(call.output)
    : undefined;
  return {
    ...native,
    kind: tool,
    outputTruncated: typeof outputTruncated === "boolean"
      ? outputTruncated
      : undefined,
    childSessionID: childSessionID as SessionID | undefined,
    children: children?.map(toolFact),
    outputContent: task
      ? {
        kind: "blocks",
        items: [{ kind: "text", format: "markdown", text: task.text }],
      }
      : outputContent?.kind === "blocks"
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
          bodyLinks: retryAction(activity),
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

function retryAction(
  activity: NonNullable<Extract<MappedPart, { kind: "external" }>["activity"]>,
): NonNullable<NonNullable<PartFact["activity"]>["bodyLinks"]> | undefined {
  if (activity.kindLabel !== "retry") return;
  const last = activity.body?.at(-1);
  if (last?.b !== "paragraph" || last.inline.length !== 1) return;
  const link = last.inline[0];
  if (link.i !== "link" || link.inline.length !== 1) return;
  const label = link.inline[0];
  if (label.i === "text") return [{ href: link.href, label: label.text }];
}

/** Legacy message mappers still serve page reads. Only native facts leave V1. */
export function transcriptMessageFact(
  message: MappedMessage,
  native: readonly RawPart[] = [],
  questions?: MessageFact["questions"],
  liveText?: ReadonlyMap<RawPart, string>,
): MessageFact {
  const { id, role, time, source, sourceOrder } = message;
  const rawParts = new Map(native.map(function rawPart(raw) {
    return [raw.id, raw] as const;
  }));
  const parts = message.parts.map(function partFact(part) {
    const raw = rawParts.get(part.id);
    const checkpoint = raw && liveText?.get(raw);
    return checkpoint === undefined
      ? transcriptPartFact(part, raw)
      : { ...transcriptPartFact(part), text: checkpoint };
  });
  const base = { id, role, time, source, sourceOrder, parts, questions };
  if (role === "user") {
    const { origin, agent, model, variant } = message;
    return { ...base, origin, agent, model, variant };
  }
  const { replyTo, outcomeTime, runStatus: status } = message;
  const runStatus: MessageFact["runStatus"] = status && {
    turnID: status.turnID,
    at: status.at,
    state: status.state,
    ...("cause" in status ? { cause: status.cause } : {}),
    ...(status.state === "retrying" ? { attempt: status.attempt } : {}),
  };
  const runFailure = status?.state === "failed" ? status.failure : undefined;
  if (role === "context") {
    return {
      ...base,
      replyTo,
      ...(outcomeTime && { outcomeTime }),
      runStatus,
      runFailure,
      revert: message.revert,
    };
  }
  const { agent, model, terminal, tokens, cost, error, interrupted } = message;
  return {
    ...base,
    replyTo,
    ...(outcomeTime && { outcomeTime }),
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
