// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  MessageFact,
  ReportPort,
  SessionFact,
  StreamID,
  TranscriptReport,
} from "@otk/contract";
import { antigravitySessionID as ids } from "../ids.ts";
import {
  assignHistoryOrder,
  mergeLiveTurnHistory,
  SessionHistory,
} from "../history.ts";
import { AcpPeer } from "../rpc.ts";
import { directory } from "./fixture.ts";

Deno.test("ACP assigns history order without mutating decoder facts", () => {
  const messages: MessageFact[] = [
    { id: "acp:8:user", role: "user", time: { created: 0 }, parts: [] },
    {
      id: "acp:10:user",
      role: "user",
      time: { created: 0 },
      sourceOrder: 42,
      parts: [],
    },
  ];
  assertEquals(assignHistoryOrder(messages), [
    { ...messages[0], sourceOrder: 0 },
    { ...messages[1], sourceOrder: 1 },
  ]);
  assertEquals(messages.map(({ sourceOrder }) => sourceOrder), [undefined, 42]);
});

Deno.test("ACP live history merge preserves replay order and skips duplicate live IDs", function testHistoryMerge() {
  const replayed: MessageFact = {
    id: "persisted",
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const unique = { ...replayed, id: "current" };
  const overlap = { ...replayed, time: { created: 2 } };
  assertEquals(mergeLiveTurnHistory([replayed], [overlap, unique]), [
    replayed,
    unique,
  ]);
});

Deno.test("ACP coalesces only a matching trailing synthetic user and preserves live attachments", () => {
  const replayed: MessageFact = {
    id: "acp:user:native-key",
    role: "user",
    time: { created: 0 },
    parts: [{ kind: "text", id: "replay-text", text: "do hotfix" }],
  };
  const live: MessageFact = {
    ...replayed,
    id: "caller-owned",
    time: { created: 2000 },
    parts: [
      { kind: "text", id: "first", text: "do " },
      { kind: "file", id: "attachment", name: "Image", mime: "image/png" },
      { kind: "text", id: "last", text: "hotfix" },
    ],
  };
  assertEquals(mergeLiveTurnHistory([replayed], [live]), [live]);

  const unrelated = { ...replayed, id: "other-caller" };
  const empty = { ...replayed, parts: [] };
  const different = {
    ...replayed,
    parts: [{ kind: "text" as const, id: "different", text: "stop" }],
  };
  const withReplayAttachment = {
    ...replayed,
    parts: [...replayed.parts, { kind: "file" as const, id: "replay-file" }],
  };
  for (const keep of [unrelated, empty, different, withReplayAttachment]) {
    assertEquals(mergeLiveTurnHistory([keep], [live]), [keep, live]);
  }
  assertEquals(mergeLiveTurnHistory([replayed, unrelated], [live]), [
    replayed,
    unrelated,
    live,
  ]);
});

Deno.test("SessionHistory.reset fences an in-flight snapshot from re-marking the session snapshotted", async () => {
  const reports: TranscriptReport[] = [];
  const loadEntered = Promise.withResolvers<void>();
  const releaseLoad = Promise.withResolvers<void>();
  const stream = "stream-1" as StreamID;
  const sessionID = ids.encode("in-flight-history");
  const session: SessionFact = {
    id: sessionID,
    workspace: { kind: "directory", path: directory },
  };
  const report: ReportPort = {
    open: () => ({ stream }),
    close() {},
    status() {},
    sessions() {},
    transcript: (input) => reports.push(structuredClone(input)),
    requests() {},
    projects() {},
  };
  let calls = 0;
  const peer = new AcpPeer(
    new ReadableStream(),
    new WritableStream(),
    {
      notification() {},
      request: () => Promise.reject(new Error("unexpected")),
    },
  );
  const history = new SessionHistory({
    report,
    state: () => ({ stream, peer, load: true, generation: "gen-1" }),
    active: () => peer,
    record: () => Promise.resolve({ value: session }),
    pipe: () => {
      const command = new TransformStream<Uint8Array, Uint8Array>();
      const response = new TransformStream<Uint8Array, Uint8Array>();
      const server = new AcpPeer(command.readable, response.writable, {
        notification() {},
        async request(method) {
          if (method === "initialize") {
            return { protocolVersion: 1, agentCapabilities: {} };
          }
          calls++;
          if (calls === 1) {
            loadEntered.resolve();
            await releaseLoad.promise;
          }
          return {};
        },
      });
      const done = server.done.catch(() => {});
      return Promise.resolve({
        handle: `pipe-${calls}`,
        stdout: response.readable,
        stdin: command.writable,
        stderr: new ReadableStream(),
        exit: done.then(() => ({ code: 0 })),
      });
    },
    signal: (signal) => signal,
    requestSignal: (_method, signal) => signal ?? new AbortController().signal,
    diagnostics: () => ({ stray() {}, dropped() {} }),
    read: (target, method, params, signal) =>
      target.call(method, params, signal),
    setup: () => ({ sessionId: ids.decode(sessionID), cwd: directory }),
    setCatalog() {},
    recoverAuth() {},
    authUnavailable() {},
  });
  const record = { value: session };
  const signal = new AbortController().signal;
  const first = history.ensureSnapshot(record, signal);
  await loadEntered.promise;
  history.reset();
  // Both start before the superseded load ends: one new load serves them.
  const next = Promise.all([
    history.ensureSnapshot(record, signal),
    history.ensureSnapshot(record, signal),
  ]);
  releaseLoad.resolve();
  await first;
  assertEquals(reports, []);
  await next;
  assertEquals(reports.length, 1);
  assertEquals(calls, 2);
  await peer.close();
});
