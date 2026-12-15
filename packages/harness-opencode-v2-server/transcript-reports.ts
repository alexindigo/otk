// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  MessageFact,
  MessagePageFacts,
  MessagesListResult,
  PartFact,
  ReportPort,
  SelectionFact,
  SessionFact,
  SessionID,
  StreamID,
  ToolCallFact,
  TranscriptReport,
} from "@otk/contract";
import { activityBodySource, type mapMessage } from "./classify.ts";
import { reportedSessionRead } from "./metadata.ts";
import { referenced } from "./native-source.ts";
import type { Transcript } from "./transcript.ts";

type MappedMessage = ReturnType<typeof mapMessage>;
type MappedPart = MappedMessage["parts"][number];
type MessagePage = Awaited<ReturnType<Transcript["page"]>>;
/** Only native observations which have a report representation. */
type NativeObservation =
  | { op: "message.upsert"; message: MappedMessage }
  | { op: "message.remove"; messageID: string }
  | { op: "part.upsert"; messageID: string; part: MappedPart }
  | { op: "part.remove"; messageID: string; partID: string }
  | { op: "session.selection"; selection: SelectionFact }
  | { op: "session.revert.committed"; boundaryID: string; at: number }
  | {
    op: "todo.set";
    items: NonNullable<NonNullable<TranscriptReport["state"]>["todos"]>;
  }
  | {
    op: "diff.set";
    files: NonNullable<NonNullable<TranscriptReport["state"]>["diff"]>;
  };

function partText(part: Extract<MappedPart, { kind: "text" | "reasoning" }>) {
  if (part.source?.payload !== undefined) return part.source.payload;
  // Inbox prompt parts are already source-referenced but stay literal text.
  const [block] = part.blocks;
  if (
    part.kind === "text" && part.blocks.length === 1 &&
    block?.b === "paragraph" && block.inline.length === 1 &&
    block.inline[0].i === "text"
  ) return block.inline[0].text;
}

/** These reads remain native; the port never returns a publication baseline. */
export interface TranscriptReportTarget {
  port: ReportPort;
  stream(): StreamID | undefined;
}

export interface V2PageFacts {
  items: MessageFact[];
  older?: string;
  session: MessagePage["session"];
  prompt?: MessagePage["prompt"];
  questionTurns?: MessagePage["questionTurns"];
  turns?: MessagePage["turns"];
}

export function nativePageSession(
  session: V2PageFacts["session"],
): SessionFact {
  const { revert, selection, revertCommitted, errorState, notices } = session;
  const preview = revert?.prompt;
  return {
    ...reportedSessionRead(session),
    selection,
    revertCommitted,
    failure: errorState,
    notices,
    revert: revert && {
      ...revert,
      prompt: preview && {
        ...preview,
        parts: preview.parts.filter(function nativePart(part) {
          return part.kind === "text" ||
            (part.kind === "file" && part.source === "history");
        }),
      },
    },
  };
}

/** Align replyRanges and questionSteps with the mapped items' replyTo turn IDs. */
export function alignedPageTurns(
  items: readonly MappedMessage[],
  boundaries: readonly NonNullable<MessagePageFacts["replyRanges"]>[number][],
  questionSteps?: MessagePageFacts["questionSteps"],
): {
  replyRanges: NonNullable<MessagePageFacts["replyRanges"]>[number][];
  questionSteps?: MessagePageFacts["questionSteps"];
} {
  const mappedTurnByMessage = new Map<string, string>();
  const messagesByTurn = new Map<string, string[]>();
  for (const item of items) {
    if (item.role !== "assistant") continue;
    const turnID = item.replyTo ?? item.id;
    mappedTurnByMessage.set(item.id, turnID);
    const list = messagesByTurn.get(turnID) ?? [];
    list.push(item.id);
    messagesByTurn.set(turnID, list);
  }
  const byTurn = new Map(boundaries.map((b) => [b.turnID, b]));
  const result = new Map<
    string,
    NonNullable<MessagePageFacts["replyRanges"]>[number]
  >();
  for (const boundary of boundaries) {
    const firstTurn = boundary.firstID
      ? mappedTurnByMessage.get(boundary.firstID)
      : undefined;
    const lastTurn = boundary.lastID
      ? mappedTurnByMessage.get(boundary.lastID)
      : undefined;
    const displaced = (firstTurn && firstTurn !== boundary.turnID) ||
      (lastTurn && lastTurn !== boundary.turnID);
    if (!displaced) result.set(boundary.turnID, boundary);
  }
  for (const [turnID, ids] of messagesByTurn) {
    if (result.has(turnID)) continue;
    const prior = byTurn.get(turnID);
    const priorFirst = prior?.firstID &&
        mappedTurnByMessage.get(prior.firstID) === turnID
      ? prior.firstID
      : undefined;
    const priorLast = prior?.lastID &&
        mappedTurnByMessage.get(prior.lastID) === turnID
      ? prior.lastID
      : undefined;
    result.set(turnID, {
      turnID,
      firstID: priorFirst ?? ids[0],
      lastID: priorLast ?? ids.at(-1),
      complete: prior?.complete ?? false,
    });
  }
  const remappedQuestions = questionSteps?.map((step) => {
    const turnID = mappedTurnByMessage.get(step.messageID);
    return turnID && turnID !== step.turnID ? { ...step, turnID } : step;
  });
  return {
    replyRanges: [...result.values()],
    ...(remappedQuestions ? { questionSteps: remappedQuestions } : {}),
  };
}

/** Shape the native read value, not its legacy page projection. */
export function nativePageResult(value: {
  items: readonly MappedMessage[];
  session: V2PageFacts["session"];
  older?: string;
  prompt?: V2PageFacts["prompt"];
  questionSteps?: MessagePageFacts["questionSteps"];
  replyRanges?: MessagePageFacts["replyRanges"];
}): MessagesListResult {
  const { session, prompt, questionSteps, replyRanges, items, older } = value;
  return {
    items: items.map(nativeMessageFact),
    older,
    page: {
      session: nativePageSession(session),
      activePrompt: prompt && {
        messageID: prompt.id,
        agent: prompt.agent,
        model: prompt.model,
        variant: prompt.variant,
      },
      questionSteps,
      replyRanges,
    },
  };
}

export function nativeToolFact(
  call: Extract<MappedPart, { kind: "tool" }>["call"],
): ToolCallFact {
  const {
    tool,
    children,
    outputContent,
    progress: _progress,
    childSessionID,
    outputTruncated,
    ...body
  } = {
    progress: undefined,
    childSessionID: undefined,
    outputTruncated: undefined,
    ...call,
  };
  return {
    ...body,
    kind: tool,
    outputTruncated: typeof outputTruncated === "boolean"
      ? outputTruncated
      : undefined,
    childSessionID: childSessionID as SessionID | undefined,
    children: children?.map(nativeToolFact),
    outputContent: outputContent?.kind === "blocks"
      ? { kind: "blocks", text: call.output }
      : outputContent,
  };
}

/** Native references survive conversion, raw text never comes from rendered blocks. */
export function nativePartFact(part: MappedPart, messageID: string): PartFact {
  const source = "source" in part
    ? referenced({ ...part }, messageID).source
    : undefined;
  switch (part.kind) {
    case "text":
    case "reasoning": {
      const { blocks: _blocks, stream: _stream, ...identity } = part;
      return { ...identity, source, text: partText(part) };
    }
    case "tool": {
      const portable = referenced(structuredClone(part), messageID);
      return { ...portable, call: nativeToolFact(portable.call) };
    }
    case "external": {
      const { activity, failure, ...identity } = part;
      return {
        ...identity,
        source,
        publicFailure: failure,
        activity: activity && {
          ...activity,
          child: activity.child && {
            ...activity.child,
            sessionID: activity.child.sessionID as SessionID,
          },
          entity: activity.entity && {
            ...activity.entity,
            sessionID: activity.entity.sessionID as SessionID | undefined,
          },
          parameters: activity.parameters?.map(function parameter(value) {
            return {
              ...value,
              child: value.child && {
                ...value.child,
                sessionID: value.child.sessionID as SessionID,
              },
              entity: value.entity && {
                ...value.entity,
                sessionID: value.entity.sessionID as SessionID | undefined,
              },
            };
          }),
          body: activityBodySource(activity.body),
        },
      };
    }
    default:
      return { ...part, source };
  }
}

export function nativeMessageFact(message: MappedMessage): MessageFact {
  const { id, role, time, sourceOrder } = message;
  const source = referenced({ ...message, parts: [] }, id).source;
  const parts = message.parts.map(function part(value) {
    return nativePartFact(value, id);
  });
  const base = { id, role, time, source, sourceOrder, parts };
  if (role === "user") {
    const { agent, model, variant, origin, inbox } = message;
    return {
      ...base,
      agent,
      model,
      variant,
      origin,
      // Native V2 keeps the submitted inbox identity when it becomes a message.
      correlation: origin ? undefined : id,
      deliveryMode: inbox?.delivery,
    };
  }
  const status = message.runStatus;
  const outcome = message.outcomeTime === undefined
    ? {}
    : { outcomeTime: message.outcomeTime };
  const runFailure = status?.state === "failed" ? status.failure : undefined;
  const runStatus = status && {
    turnID: status.turnID,
    at: status.at,
    state: status.state,
    ...(status.state === "failed" ? { cause: status.cause } : {}),
    ...(status.state === "retrying"
      ? { cause: status.cause, attempt: status.attempt }
      : {}),
  };
  if (role === "assistant") {
    const {
      agent,
      model,
      terminal,
      replyTo,
      tokens,
      cost,
      error,
      interrupted,
    } = message;
    return {
      ...base,
      ...outcome,
      agent,
      model,
      terminal,
      replyTo,
      runStatus,
      runFailure,
      tokens,
      cost,
      error,
      interrupted,
    };
  }
  return {
    ...base,
    ...outcome,
    replyTo: message.replyTo,
    runStatus,
    runFailure,
    revert: message.revert,
  };
}

/** Adapter-side fact emission over the stream leased by the V2 start. */
export class V2TranscriptReports {
  #text = new Map<string, Map<string, string>>();
  #snapshots = new Set<string>();

  constructor(readonly target: TranscriptReportTarget) {}

  transcript(
    session: string,
    facts: Omit<TranscriptReport, "stream" | "session">,
  ) {
    const stream = this.target.stream();
    if (stream !== undefined) {
      this.target.port.transcript({
        stream,
        session: session as SessionID,
        ...facts,
      });
    }
  }

  activity(session: string, fact: Omit<ActivityFact, "session">) {
    const stream = this.target.stream();
    if (stream !== undefined) {
      this.target.port.sessions({
        stream,
        activity: [{ session: session as SessionID, ...fact }],
      });
    }
  }

  /** Native text events provide deltas, not offsets. Source uses these same bytes. */
  startText(session: string, message: string, part: PartFact): void {
    const parts = this.#text.get(session) ?? new Map<string, string>();
    if (parts.has(part.id)) return;
    parts.set(part.id, "");
    this.#text.set(session, parts);
    this.transcript(session, { upsert: { parts: [{ message, part }] } });
  }

  text(session: string, part: string): string | undefined {
    return this.#text.get(session)?.get(part);
  }

  appendText(
    session: string,
    message: string,
    part: string,
    text: string,
  ): void {
    const parts = this.#text.get(session);
    const prior = parts?.get(part);
    if (prior !== undefined) parts?.set(part, prior + text);
    // With no native start, send the unseeded change for the OTK repair owner.
    this.transcript(session, {
      append: [{ message, part, offset: prior?.length ?? 0, text }],
    });
  }

  endText(
    session: string,
    message: string,
    part: PartFact,
    text: string,
  ): void {
    this.#text.get(session)?.delete(part.id);
    this.transcript(session, {
      upsert: { parts: [{ message, part: { ...part, text } }] },
      final: [{ key: { message, part: part.id }, text, kind: part.kind }],
    });
  }

  releaseText(session?: string): void {
    if (session === undefined) {
      this.#text.clear();
      this.#snapshots.clear();
    } else {
      this.#text.delete(session);
      this.#snapshots.delete(session);
    }
  }

  snapshot(session: string, messages: MappedMessage[]): void {
    if (this.#snapshots.has(session) || this.target.stream() === undefined) {
      return;
    }
    this.#snapshots.add(session);
    this.transcript(session, {
      snapshot: { messages: messages.map(nativeMessageFact) },
    });
  }

  publish(session: string, event: NativeObservation): void {
    switch (event.op) {
      case "message.upsert":
        this.transcript(session, {
          upsert: { messages: [nativeMessageFact(event.message)] },
        });
        return;
      case "message.remove":
        this.transcript(session, { remove: { messages: [event.messageID] } });
        return;
      case "part.upsert":
        this.transcript(session, {
          upsert: {
            parts: [{
              message: event.messageID,
              part: nativePartFact(event.part, event.messageID),
            }],
          },
        });
        return;
      case "part.remove":
        this.transcript(session, {
          remove: { parts: [{ message: event.messageID, part: event.partID }] },
        });
        return;
      case "session.selection":
        this.transcript(session, { state: { selection: event.selection } });
        return;
      case "session.revert.committed":
        this.transcript(session, {
          state: {
            revertCommitted: { boundaryID: event.boundaryID, at: event.at },
          },
        });
        return;
      case "todo.set":
        this.transcript(session, { state: { todos: event.items } });
        return;
      case "diff.set":
        this.transcript(session, { state: { diff: event.files } });
        return;
    }
  }
}
