// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  MessageFact,
  PartFact,
  ReportPort,
  SessionID,
  StreamID,
  TranscriptReport,
} from "@otk/contract";

type PartState = {
  kind: PartFact["kind"];
  text: string;
  appended?: true;
  certified?: true;
};
type MessageState = {
  role?: MessageFact["role"];
  terminal?: true;
  parts: Map<string, PartState>;
  ended: Set<string>;
};
type TranscriptState = Map<string, MessageState>;

function messageState(messages: TranscriptState, id: string): MessageState {
  const state: MessageState = messages.get(id) ??
    { parts: new Map(), ended: new Set() };
  messages.set(id, state);
  return state;
}

function observePart(message: MessageState, part: PartFact): void {
  if (message.role === "user" && part.kind === "text") {
    assert(typeof part.text === "string", `User part ${part.id} has no text`);
  }
  const current = message.parts.get(part.id);
  if (current?.appended) {
    assertEquals(part.kind, current.kind, `Kind of streamed part ${part.id}`);
  } else {
    message.parts.set(part.id, { kind: part.kind, text: part.text ?? "" });
  }
}

function observeMessage(messages: TranscriptState, fact: MessageFact): void {
  const message = messageState(messages, fact.id);
  message.role = fact.role;
  for (const part of fact.parts) observePart(message, part);
  if (
    fact.role !== "assistant" ||
    (!fact.terminal && fact.time.completed === undefined)
  ) return;
  message.terminal = true;
  const body = new Map(fact.parts.map(function byPartID(part) {
    return [part.id, part.text];
  }));
  for (const [id, part] of message.parts) {
    if (!part.appended || (part.certified && !body.has(id))) continue;
    assertEquals(body.get(id), part.text, `Terminal body of ${id}`);
    part.certified = true;
  }
}

function observeTranscript(messages: TranscriptState, input: TranscriptReport) {
  for (const fact of input.snapshot?.messages ?? []) {
    observeMessage(messages, fact);
  }
  for (const fact of input.upsert?.messages ?? []) {
    observeMessage(messages, fact);
  }
  for (const { message, part } of input.upsert?.parts ?? []) {
    observePart(messageState(messages, message), part);
  }
  for (const append of input.append ?? []) {
    const message = messages.get(append.message);
    assert(message?.role === "assistant", `Append to ${append.message}`);
    const part = message.parts.get(append.part);
    assert(
      part?.kind === "text" || part?.kind === "reasoning",
      `Append without an introduced text or reasoning part: ${append.part}`,
    );
    assert(
      !message.terminal && !message.ended.has(append.part),
      `Append after completion of ${append.part}`,
    );
    assertEquals(append.offset, part.text.length, `Offset of ${append.part}`);
    part.text += append.text;
    part.appended = true;
  }
  for (const { message, part } of input.ended ?? []) {
    messageState(messages, message).ended.add(part);
  }
  for (const { key, text, kind } of input.final ?? []) {
    const message = messageState(messages, key.message);
    const part = message.parts.get(key.part);
    if (part?.appended) {
      assertEquals(text, part.text, `Canonical body of ${key.part}`);
      if (kind !== undefined) assertEquals(kind, part.kind);
      part.certified = true;
    }
    message.ended.add(key.part);
  }
  for (const id of input.endedReplies ?? []) {
    messageState(messages, id).terminal = true;
  }
}

/** Checks the producer's raw transcript facts before forwarding each report. */
export function wrapTranscriptInvariants(report: ReportPort): ReportPort {
  const streams = new Map<StreamID, Map<SessionID, TranscriptState>>();
  return {
    open: report.open.bind(report),
    status: report.status.bind(report),
    sessions: report.sessions.bind(report),
    requests: report.requests.bind(report),
    requestsAtLocation: report.requestsAtLocation?.bind(report),
    projects: report.projects.bind(report),
    transcript(input) {
      const sessions = streams.get(input.stream) ??
        new Map<SessionID, TranscriptState>();
      const messages = sessions.get(input.session) ??
        new Map<string, MessageState>();
      streams.set(input.stream, sessions);
      sessions.set(input.session, messages);
      observeTranscript(messages, input);
      report.transcript(input);
    },
    close(input) {
      try {
        for (const messages of streams.get(input.stream)?.values() ?? []) {
          for (const message of messages.values()) {
            for (const [id, part] of message.parts) {
              assert(
                !part.appended || part.certified,
                `Uncertified part ${id}`,
              );
            }
          }
        }
      } finally {
        streams.delete(input.stream);
        report.close(input);
      }
    },
  };
}
