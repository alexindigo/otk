// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import { TranscriptRepair } from "../../../../core/reports/transcript-repair.ts";

Deno.test("terminal repair joins the cancelled same-key read while other keys can proceed", async function testTerminalJoin() {
  const session = "test-session" as SessionID;
  const stored = Promise.withResolvers<MessageFact | undefined>();
  const admitted = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<MessageFact | undefined>();
  const applied = Promise.withResolvers<void>();
  const reads: { message: string; signal: AbortSignal }[] = [];
  const results: MessageFact[] = [];
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 2, recoverypending: 8 },
    wanted() {
      return true;
    },
    read({ messageID }, signal) {
      reads.push({ message: messageID, signal });
      if (messageID === "other") return Promise.resolve(undefined);
      if (reads.length === 1) return stored.promise;
      admitted.resolve();
      return replacement.promise;
    },
    apply(_key, fact) {
      results.push(fact);
      applied.resolve();
      return true;
    },
    publish() {},
    reconcile() {},
    failed() {},
  });
  const body: MessageFact = {
    role: "assistant",
    id: "reply",
    time: { created: 1 },
    parts: [],
  };
  const terminal: MessageFact = { ...body, terminal: true };
  try {
    repair.request(session, "reply", "p", true);
    repair.terminal(session, "reply");
    assertEquals(reads[0]?.signal.aborted, true);
    repair.request(session, "other", "p", true);
    assertEquals(reads.map(({ message }) => message), ["reply", "other"]);
    stored.resolve(body);
    await admitted.promise;
    assertEquals(reads.map(({ message }) => message), [
      "reply",
      "other",
      "reply",
    ]);
    assertEquals(results, []);
    replacement.resolve(terminal);
    await applied.promise;
    assertEquals(results, [terminal]);
  } finally {
    stored.resolve(undefined);
    replacement.resolve(undefined);
    await repair.stop();
  }
});

Deno.test("repair coalesces exact parts and cancels queued reads before admission", async function testQueuedRepairRelease() {
  const viewer = "viewer" as SessionID;
  const released = "released" as SessionID;
  const reply: MessageFact = {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [],
  };
  const blocked = Promise.withResolvers<MessageFact>();
  const received = Promise.withResolvers<ReadonlySet<string> | undefined>();
  const reads: string[] = [];
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 8 },
    wanted() {
      return true;
    },
    read({ messageID }) {
      reads.push(messageID);
      return blocked.promise;
    },
    apply(_key, _message, parts) {
      received.resolve(parts);
      return true;
    },
    publish() {},
    reconcile() {},
    failed(error) {
      throw error;
    },
  });
  try {
    repair.requestReported(released, "cancelled", "first");
    repair.release(released);
    await Promise.resolve();
    assertEquals(reads, []);
    repair.requestReported(viewer, reply.id, "first");
    repair.requestReported(viewer, reply.id, "second");
    await Promise.resolve();
    assertEquals(reads, [reply.id]);
    repair.supersede(viewer, reply.id, "first");
    blocked.resolve(reply);
    const parts = await received.promise;
    assertEquals([...parts ?? []], ["second"]);
    await repair.stop();
    assertEquals(reads, [reply.id]);
  } finally {
    blocked.resolve(reply);
    await repair.stop();
  }
});

Deno.test("repair admission is instance-wide and equal message IDs do not share an owner", async function testIndependentSessions() {
  const [a, b, c, d] = ["a", "b", "c", "d"] as SessionID[];
  const reads: {
    session: SessionID;
    signal: AbortSignal;
    result: PromiseWithResolvers<MessageFact | undefined>;
  }[] = [];
  const applied: SessionID[] = [];
  const admitted = Promise.withResolvers<void>();
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 2, recoverypending: 8 },
    wanted() {
      return true;
    },
    read({ session }, signal) {
      const result = Promise.withResolvers<MessageFact | undefined>();
      reads.push({ session, signal, result });
      if (session === c) admitted.resolve();
      return result.promise;
    },
    apply({ session }) {
      applied.push(session);
      return true;
    },
    publish() {},
    reconcile() {},
    failed(error) {
      throw error;
    },
  });
  const reply: MessageFact = {
    role: "assistant",
    id: "same",
    time: { created: 1 },
    parts: [],
  };
  try {
    for (const id of [a, b, c, d]) repair.requestReported(id, reply.id, "p");
    repair.release(d);
    await Promise.resolve();
    assertEquals(
      reads.map(function session(read) {
        return read.session;
      }),
      [a, b],
    );
    reads[0].result.resolve(reply);
    await admitted.promise;
    assertEquals(
      reads.map(function session(read) {
        return read.session;
      }),
      [a, b, c],
    );
    repair.supersede(b, reply.id, "p");
    assertEquals(reads[1].signal.aborted, true);
    reads[1].result.resolve(reply);
    await reads[1].result.promise;
    assertEquals(applied, [a]);
  } finally {
    const stopped = repair.stop();
    for (const read of reads) read.result.resolve(undefined);
    await stopped;
  }
});

Deno.test("repair overflow cancels fine work and reconciles at most once on a terminal edge", async function testRepairOverflow() {
  const session = "overflow" as SessionID;
  const result = Promise.withResolvers<MessageFact>();
  const reads: string[] = [];
  const reconciled: SessionID[] = [];
  const applied: string[] = [];
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 2 },
    wanted() {
      return true;
    },
    read({ messageID }) {
      reads.push(messageID);
      return result.promise;
    },
    apply({ messageID }) {
      applied.push(messageID);
      return true;
    },
    publish() {},
    reconcile(id) {
      reconciled.push(id);
    },
    failed(error) {
      throw error;
    },
  });
  const reply: MessageFact = {
    role: "assistant",
    id: "fresh",
    time: { created: 1 },
    parts: [],
  };
  try {
    repair.requestReported(session, "m1", "p1");
    repair.requestReported(session, "m2", "p2");
    for (let i = 3; i < 10_003; i++) {
      repair.requestReported(session, `m${i}`, `p${i}`);
    }
    await Promise.resolve();
    assertEquals(reconciled, [session]);
    assertEquals(repair.snapshot(session), []);
    assertEquals(reads, []);
    repair.terminal(session, "m1");
    repair.terminal(session, "m2");
    assertEquals(reconciled, [session, session]);
    repair.release(session);
    repair.requestReported(session, reply.id, "p");
    await Promise.resolve();
    assertEquals(reads, [reply.id]);
    result.resolve(reply);
    await result.promise;
    assertEquals(applied, [reply.id]);
  } finally {
    result.resolve(reply);
    await repair.stop();
  }
});
