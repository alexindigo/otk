// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp, Message, MessagePage, Part } from "@otk/protocol";

/** Transient native inbox queue items are ephemeral live queue state, not
 * committed transcript history, and must never enter durable held storage. */
export function isTransientInboxMessage(message: Message): boolean {
  return (message.role === "user" && !!message.inbox) ||
    message.source?.kind?.endsWith("/inbox") === true;
}

type HeldOperation = Extract<ContentOp, {
  op:
    | "message.upsert"
    | "message.remove"
    | "message.clock"
    | "part.upsert"
    | "part.remove"
    | "task.progress";
}>;
const raw = Symbol("raw held transcript input");
export type RawHeldContent = { readonly [raw]: HeldOperation };
export type RawHeldPage = {
  readonly [raw]: readonly {
    message: Message;
    unresolved: ReadonlyMap<number, string>;
  }[];
  readonly older: MessagePage["older"];
};
type RawPart = (messageID: string, part: Part) => Part | undefined;

function unprojected(_messageID: string, part: Part): Part | undefined {
  // An independent adapter may supply already complete records, but its live
  // append base (or pending paint) is never evidence of a complete body.
  return (part.kind === "text" || part.kind === "reasoning") &&
      (part.stream || part.pending)
    ? undefined
    : part;
}

function resolvePart(
  resolve: RawPart,
  messageID: string,
  part: Part,
): Part | undefined {
  const candidate = resolve(messageID, part);
  return candidate && unprojected(messageID, candidate);
}

function rawMessage(message: Message, part: RawPart) {
  const unresolved = new Map<number, string>();
  const parts = message.parts.flatMap((p, index) => {
    const body = resolvePart(part, message.id, p);
    if (body) return [body];
    unresolved.set(index, p.id);
    return [];
  });
  return { message: { ...message, parts } as Message, unresolved };
}

/** Only the ingress, not the numbered wire sink, can resolve projected text. */
export function rawHeldContent(
  op: Exclude<ContentOp, { op: "part.blocks" }>,
  part: RawPart = unprojected,
): RawHeldContent | undefined {
  switch (op.op) {
    case "message.upsert": {
      if (isTransientInboxMessage(op.message)) return;
      const body = rawMessage(op.message, part);
      if (body.unresolved.size) return;
      return { [raw]: { ...op, message: body.message } };
    }
    case "part.upsert": {
      const body = resolvePart(part, op.messageID, op.part);
      if (body) return { [raw]: { ...op, part: body } };
      return;
    }
    case "message.remove":
    case "message.clock":
    case "part.remove":
    case "task.progress":
      return { [raw]: op };
  }
}

export function rawHeldPage(
  page: Pick<MessagePage, "items" | "older">,
  part: RawPart = unprojected,
): RawHeldPage {
  return {
    [raw]: page.items
      .filter((m) => !isTransientInboxMessage(m))
      .map((m) => rawMessage(m, part)),
    older: page.older,
  };
}

export function heldOperation(input: RawHeldContent): HeldOperation {
  return input[raw];
}

export function heldPageItems(
  input: RawHeldPage,
  previous: Message[],
): Message[] {
  const retained = new Map(previous.map((row) => [row.id, row]));
  return input[raw].map(({ message, unresolved }) => {
    if (!unresolved.size) return message;
    const last = new Map(retained.get(message.id)?.parts.map((p) => [p.id, p]));
    const known = message.parts.values();
    const parts: Part[] = [];
    for (let i = 0; i < message.parts.length + unresolved.size; i++) {
      const id = unresolved.get(i);
      const part = id === undefined ? known.next().value : last.get(id);
      if (part) parts.push(part);
    }
    return { ...message, parts };
  });
}
