// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import { TranscriptRepair } from "../../../../core/reports/transcript-repair.ts";

const session = "test-session" as SessionID;

Deno.test("V2 recovery admission bounds reads, joins cancellation, and collapses fine-key overflow", async function testRecoveryAdmission() {
  const signals: AbortSignal[] = [];
  let reconciles = 0, active = 0, peak = 0;
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 2, recoverypending: 3 },
    wanted: function wanted() {
      return true;
    },
    read: function read(_key, signal) {
      signals.push(signal);
      peak = Math.max(peak, ++active);
      return new Promise(function waitForCancellation(_resolve, reject) {
        signal.addEventListener("abort", function cancel() {
          active--;
          reject(signal.reason);
        }, { once: true });
      });
    },
    apply: function apply() {
      return true;
    },
    publish: function publish() {},
    reconcile: function reconcile() {
      reconciles++;
    },
    failed: function failed() {},
  });
  repair.request(session, "m1", "p1");
  repair.request(session, "m2", "p2");
  repair.request(session, "m3", "p3");
  assertEquals(signals.length, 2);
  repair.request(session, "m4", "p4");
  assertEquals(reconciles, 1);
  assertEquals(
    signals.every(function aborted(signal) {
      return signal.aborted;
    }),
    true,
  );
  repair.request(session, "m5", "p5");
  await repair.stop();
  assertEquals(peak, 2);
  assertEquals(active, 0);
  assertEquals(signals.length, 2);
});

Deno.test("report repair is keyed, exposes failure and reads again only on explicit Retry", async function testRecoveryRetry() {
  const gates = [
    Promise.withResolvers<MessageFact>(),
    Promise.withResolvers<MessageFact>(),
  ];
  const unavailable = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  const states: string[] = [], applied: string[] = [];
  let reads = 0;
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 4 },
    wanted: function wanted() {
      return true;
    },
    read: function read({ messageID }) {
      assertEquals(messageID, "reply");
      return gates[reads++].promise;
    },
    apply: function apply(_key, fact) {
      applied.push(fact.id);
      return true;
    },
    publish: function publish(_key, _part, _generation, state) {
      states.push(state);
      if (state === "unavailable") unavailable.resolve();
      if (state === "ready") ready.resolve();
    },
    reconcile: function reconcile() {},
    failed: function failed() {},
  });
  repair.request(session, "reply", "first");
  repair.request(session, "reply", "first");
  assertEquals(repair.snapshot(session), [{
    messageID: "reply",
    partID: "first",
    generation: 1,
    state: "recovering",
  }]);
  gates[0].reject(new Error("native unavailable"));
  await unavailable.promise;
  assertEquals(repair.snapshot(session)[0]?.state, "unavailable");
  assertEquals(reads, 1);
  repair.retry(session);
  gates[1].resolve({
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [],
  });
  await ready.promise;
  assertEquals(reads, 2);
  assertEquals(applied, ["reply"]);
  assertEquals(states, ["recovering", "unavailable", "recovering", "ready"]);
  assertEquals(repair.snapshot(session), []);
  await repair.stop();
});
