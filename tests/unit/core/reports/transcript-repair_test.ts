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
