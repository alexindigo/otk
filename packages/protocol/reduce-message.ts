// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentOp,
  isAssistantTerminal,
  type Message,
  withHelperProgress,
} from "./content.ts";
import { retainStreamMessage, retainStreamPart } from "./stream-last-good.ts";

function output(message: Message, lastOutput?: number): Message {
  return message.role === "assistant" && !isAssistantTerminal(message) &&
      lastOutput !== undefined
    ? {
      ...message,
      time: {
        ...message.time,
        lastOutput: Math.max(message.time.lastOutput || 0, lastOutput),
      },
    }
    : message;
}

/** Keyed owners supply the already-indexed part slot; pure consumers can omit it. */
export function reduceMessage(
  previous: Message | undefined,
  op: ContentOp,
  slot?: number,
): Message | undefined {
  if (op.op === "message.remove") return undefined;
  if (op.op === "message.upsert") {
    if (
      previous?.role === "assistant" && isAssistantTerminal(previous) &&
      op.message.role === "assistant" &&
      !isAssistantTerminal(op.message) && !op.restart
    ) return previous;
    const message: Message = {
      ...op.message,
      parts: op.message.parts.length ? op.message.parts : previous?.parts ?? [],
    };
    if (op.restart) {
      message.parts = message.parts.filter((part) =>
        part.kind !== "step" || part.phase !== "finish"
      );
    }
    if (message.role === "assistant" && op.message.role === "assistant") {
      message.time = {
        ...op.message.time,
        lastOutput: isAssistantTerminal(op.message)
          ? op.message.time.lastOutput
          : Math.max(
            op.message.time.lastOutput || op.message.time.created,
            previous?.role === "assistant" ? previous.time.lastOutput || 0 : 0,
          ),
      };
    }
    return retainStreamMessage(previous, message);
  }
  if (!previous) return;
  if (op.op === "message.clock") {
    return previous.role === "assistant"
      ? { ...previous, time: { ...previous.time, lastOutput: op.lastOutput } }
      : previous;
  }
  if (op.op === "task.progress") {
    const index = slot ??
      previous.parts.findIndex((part) => part.id === op.partID);
    const part = previous.parts[index];
    if (!part) return previous;
    const next = withHelperProgress(part, op.childSessionID, op.summary);
    if (next === part) return previous;
    const parts = [...previous.parts];
    parts[index] = next;
    return { ...previous, parts };
  }
  if (
    op.op !== "part.upsert" && op.op !== "part.remove" &&
    op.op !== "part.blocks"
  ) return previous;
  const id = op.op === "part.upsert" ? op.part.id : op.partID;
  const index = slot ?? previous.parts.findIndex((part) => part.id === id);
  const target = previous.parts[index];
  if (op.op === "part.remove") {
    if (index < 0) return previous;
    const parts = [...previous.parts];
    parts.splice(index, 1);
    return { ...previous, parts };
  }
  if (op.op === "part.upsert") {
    if (
      (op.part.kind === "text" || op.part.kind === "reasoning") &&
      op.part.stream &&
      (isAssistantTerminal(previous) ||
        ((target?.kind === "text" || target?.kind === "reasoning") &&
          target.stream?.epoch === op.part.stream.epoch &&
          (target.stream.generation > op.part.stream.generation ||
            (target.stream.generation === op.part.stream.generation &&
              target.stream.version > op.part.stream.version))))
    ) return previous;
    const parts = [...previous.parts];
    const part = previous.role === "assistant" &&
        !isAssistantTerminal(previous) &&
        (op.part.kind === "text" || op.part.kind === "reasoning") &&
        (op.part.stream?.mode === "replace" || op.part.stream?.recovering)
      ? retainStreamPart(target, op.part)
      : op.part;
    if (index < 0) parts.push(part);
    else parts[index] = part;
    return output({ ...previous, parts }, op.lastOutput);
  }
  if (isAssistantTerminal(previous)) {
    return previous;
  }
  if (
    (target?.kind === "text" || target?.kind === "reasoning") &&
    target.stream?.mode === "replace" && op.stream.recovering
  ) return previous;
  if (
    (target?.kind === "text" || target?.kind === "reasoning") &&
    target.stream?.epoch === op.stream.epoch &&
    target.stream.generation === op.stream.generation &&
    target.stream.version >= op.stream.version
  ) return previous;
  if (
    (target?.kind !== "text" && target?.kind !== "reasoning") ||
    !target.stream || target.stream.mode !== "appendable" ||
    target.stream.epoch !== op.stream.epoch ||
    target.stream.generation !== op.stream.generation ||
    target.stream.version !== op.baseVersion
  ) throw new Error("stream-gap");
  const parts = [...previous.parts];
  const { pending: _pending, ...shell } = target;
  parts[index] = {
    ...shell,
    blocks: [...target.blocks.slice(0, op.from), ...op.blocks],
    ...(op.pending ? { pending: op.pending } : {}),
    stream: op.stream,
  };
  return output({ ...previous, parts }, op.lastOutput);
}
