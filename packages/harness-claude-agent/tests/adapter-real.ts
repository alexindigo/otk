// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import type { MessageFact, RequestFact, SessionID } from "@otk/contract";
import { ClaudeAdapter } from "../adapter.ts";
import { call, environment, recordingContext, type Report } from "./fixture.ts";
import {
  lastText,
  lastToolResult,
  type ModelRequest,
  modelServer,
  type Reply,
} from "./model-server.ts";
import { realPlace } from "./place-real.ts";

export const say = (text: string): Reply => ({
  blocks: [{ type: "text", text }],
});
export const use = (name: string, input: unknown, said = ""): Reply => ({
  blocks: [
    ...(said ? [{ type: "text" as const, text: said }] : []),
    { type: "tool_use", name, input },
  ],
});
export const bash = (command: string) =>
  use("Bash", { command, description: "Work" }, "Working.");

/** The whole adapter over the real SDK and the real `claude`. The model says
 * what `script` tells for the prompt, or for the tool result. */
export async function realAdapter(
  script: (
    turn: { prompt: string; result?: string; request: ModelRequest },
  ) => Reply,
  settings: Record<string, unknown> = {},
) {
  const model = modelServer((request: ModelRequest) => {
    const result = lastToolResult(request);
    return script({
      prompt: lastText(request),
      request,
      ...(result && { result: JSON.stringify(result.content) }),
    });
  });
  const place = await realPlace(model.url, settings);
  const recording = recordingContext();
  const waits: { test(): unknown; done(): void }[] = [];
  const push = recording.reports.push.bind(recording.reports);
  recording.reports.push = (...reports: Report[]) => {
    const length = push(...reports);
    for (const wait of [...waits]) {
      if (!wait.test()) continue;
      waits.splice(waits.indexOf(wait), 1);
      wait.done();
    }
    return length;
  };
  const start = async () => {
    const adapter = new ClaudeAdapter(recording.context);
    await adapter.start({
      environment: environment(place.process),
      settings: {},
    });
    return adapter;
  };
  let adapter = await start();
  const activity = (id: SessionID) =>
    recording.of("sessions").flatMap(({ upsert = [] }) => upsert).findLast((
      row,
    ) => row.id === id)?.activity;
  return {
    ...recording,
    model,
    place,
    get adapter() {
      return adapter;
    },
    /** A new OTK over the same container. */
    async restart() {
      await adapter.stop();
      adapter = await start();
    },
    activity,
    /** Resolves when a report makes `test` true. */
    async until(test: () => unknown) {
      if (test()) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      const wait = { test, done: resolve };
      waits.push(wait);
      const timer = setTimeout(() => {
        waits.splice(waits.indexOf(wait), 1);
        resolve();
      }, 30_000);
      await promise;
      clearTimeout(timer);
      assert(test(), `never happened: ${test}`);
    },
    /** How many sessions of `claude` were started. */
    started: () =>
      place.inputs.filter(({ argv }) => argv.includes("--input-format")).length,
    async create(title?: string) {
      const { session } = await adapter.capabilities["sessions.create"]!
        .create!({
          workspace: { kind: "directory", path: place.project },
          title,
          idempotencyKey: crypto.randomUUID(),
        }, call());
      await adapter.capabilities["sessions.live"]!.hold!(
        { ids: [session.id] },
        call(),
      );
      return session.id;
    },
    send: (id: SessionID, text: string, more = {}) =>
      adapter.capabilities.prompt!.send!({
        id,
        correlation: `msg-${crypto.randomUUID()}`,
        parts: [{ kind: "text", text }],
        ...more,
      }, call()),
    /** The asks that are open now, as reported. */
    pending(id: SessionID) {
      const open = new Map<string, RequestFact>();
      for (const { session, upsert, remove } of recording.of("requests")) {
        if (session !== id) continue;
        for (const request of upsert ?? []) open.set(request.id, request);
        for (const gone of remove ?? []) open.delete(gone);
      }
      return [...open.values()];
    },
    reply: (requestID: string, optionId: string, note?: string) =>
      adapter.capabilities.permissions!.reply!(
        { requestID, optionId, note },
        call(),
      ),
    ended: (id: SessionID) => activity(id)?.state !== "busy",
    /** Every message, oldest first, through the ordinary reads. */
    async history(id: SessionID) {
      const all: MessageFact[] = [];
      let before: string | undefined;
      do {
        const page = await adapter.messages.list({ id, before }, call());
        all.unshift(...page.items);
        before = page.older;
      } while (before);
      return all;
    },
    async [Symbol.asyncDispose]() {
      await adapter.stop();
      await model[Symbol.asyncDispose]();
      await place[Symbol.asyncDispose]();
    },
  };
}

/** What must be the same live and from the stored transcript. */
export function comparable(messages: readonly MessageFact[]) {
  return messages.map((
    { id, role, origin, replyTo, sourceOrder, terminal, interrupted, ...rest },
  ) => ({
    id,
    role,
    origin,
    replyTo,
    sourceOrder,
    terminal,
    interrupted,
    tokens: rest.tokens,
    parts: rest.parts.map(({ id, kind, text, call }) => ({
      id,
      kind,
      text,
      call: call && { ...call, time: undefined },
    })),
  }));
}

export const texts = (messages: readonly MessageFact[]) =>
  messages.map(({ role, parts }) => [
    role,
    ...parts.map((part) => part.text ?? part.call?.output ?? part.kind),
  ]);
