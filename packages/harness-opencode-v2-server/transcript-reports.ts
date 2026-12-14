// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  MessageFact,
  PartFact,
  ReportPort,
  SessionID,
  StreamID,
  ToolCallFact,
  TranscriptReport,
} from "@otk/contract";
import { activityBodySource, type mapMessage } from "./classify.ts";
import { referenced } from "./native-source.ts";
import type { Transcript } from "./transcript.ts";

type MappedMessage = ReturnType<typeof mapMessage>;
type MappedPart = MappedMessage["parts"][number];
type MessagePage = Awaited<ReturnType<Transcript["page"]>>;
type TranscriptObservation = Parameters<
  Transcript["publication"]["publish"]
>[1];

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

  /** Transport retirement ends snapshots, not the source a viewer retains:
   * later deltas continue at its offsets. */
  suspendText(retain: (session: string) => boolean): void {
    this.#snapshots.clear();
    for (const session of this.#text.keys()) {
      if (!retain(session)) this.#text.delete(session);
    }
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

  snapshotted(session: string): boolean {
    return this.#snapshots.has(session);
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

  publish(session: string, event: TranscriptObservation): boolean {
    switch (event.op) {
      case "message.upsert":
        this.transcript(session, {
          upsert: { messages: [nativeMessageFact(event.message)] },
        });
        return true;
      case "message.remove":
        this.transcript(session, { remove: { messages: [event.messageID] } });
        return true;
      case "part.upsert":
        this.transcript(session, {
          upsert: {
            parts: [{
              message: event.messageID,
              part: nativePartFact(event.part, event.messageID),
            }],
          },
        });
        return true;
      case "part.remove":
        this.transcript(session, {
          remove: { parts: [{ message: event.messageID, part: event.partID }] },
        });
        return true;
      case "session.selection":
        this.transcript(session, { state: { selection: event.selection } });
        return true;
      case "session.revert.committed":
        this.transcript(session, {
          state: {
            revertCommitted: { boundaryID: event.boundaryID, at: event.at },
          },
        });
        return true;
      case "todo.set":
        this.transcript(session, { state: { todos: event.items } });
        return true;
      case "diff.set":
        this.transcript(session, { state: { diff: event.files } });
        return true;
      default:
        return false;
    }
  }
}
