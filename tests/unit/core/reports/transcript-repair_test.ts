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
    settled: function settled() {
      return false;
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
    Promise.withResolvers<MessageFact>(),
  ];
  const unavailable = Promise.withResolvers<void>(),
    checkpointed = Promise.withResolvers<void>(),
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
      if (applied.length === 1) checkpointed.resolve();
      return true;
    },
    settled: function settled(fact) {
      return fact.time.completed !== undefined;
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
  await checkpointed.promise;
  await Promise.resolve();
  assertEquals(reads, 2);
  assertEquals(applied, ["reply"]);
  assertEquals(states, ["recovering", "unavailable", "recovering"]);
  assertEquals(repair.snapshot(session), [{
    messageID: "reply",
    partID: "first",
    generation: 2,
    state: "recovering",
  }]);
  repair.terminal(session, "reply");
  gates[2].resolve({
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [],
  });
  await ready.promise;
  assertEquals(reads, 3);
  assertEquals(applied, ["reply", "reply"]);
  assertEquals(states, [
    "recovering",
    "unavailable",
    "recovering",
    "recovering",
    "ready",
  ]);
  assertEquals(repair.snapshot(session), []);
  await repair.stop();
});

function repairFixture(facts: MessageFact[]) {
  const states: string[] = [];
  let reads = 0;
  const settledRead = Promise.withResolvers<void>();
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 4 },
    wanted: function wanted() {
      return true;
    },
    read: function read() {
      return Promise.resolve(facts[reads++]);
    },
    apply: function apply() {
      return true;
    },
    settled: function settled(fact) {
      return fact.time.completed !== undefined;
    },
    publish: function publish(_key, _part, _generation, state) {
      states.push(state);
      if (state === "ready") settledRead.resolve();
    },
    reconcile: function reconcile() {},
    failed: function failed() {},
  });
  return {
    repair,
    states,
    settledRead: settledRead.promise,
    reads: function count() {
      return reads;
    },
  };
}

async function drainReads(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

Deno.test("a non-terminal repair point stays recovering and owns later deltas until the terminal re-read", async function testRecoveringUntilTerminal() {
  const point: MessageFact = {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [{ id: "text", kind: "text", text: "checkpoint" }],
  };
  const fixture = repairFixture([point, {
    ...point,
    time: { created: 1, completed: 2 },
  }]);
  const { repair } = fixture;
  repair.request(session, "reply", "text");
  await drainReads();
  assertEquals(fixture.reads(), 1);
  assertEquals(fixture.states, ["recovering"]);
  assertEquals(repair.owns(session, "reply", "text"), true);
  repair.request(session, "reply", "text");
  repair.retry(session);
  await drainReads();
  assertEquals(fixture.reads(), 1);
  repair.terminal(session, "other");
  assertEquals(fixture.reads(), 1);
  repair.terminal(session, "reply");
  await fixture.settledRead;
  assertEquals(fixture.reads(), 2);
  assertEquals(fixture.states, ["recovering", "recovering", "ready"]);
  assertEquals(repair.owns(session, "reply", "text"), false);
  repair.terminal(session);
  await drainReads();
  assertEquals(fixture.reads(), 2);
  await repair.stop();
});

Deno.test("a settled repair point is ready without a terminal edge", async function testSettledPoint() {
  const fixture = repairFixture([{
    id: "reply",
    role: "assistant",
    time: { created: 1, completed: 2 },
    parts: [],
  }]);
  fixture.repair.request(session, "reply", "text");
  await fixture.settledRead;
  assertEquals(fixture.reads(), 1);
  assertEquals(fixture.states, ["recovering", "ready"]);
  assertEquals(fixture.repair.snapshot(session), []);
  await fixture.repair.stop();
});

Deno.test("completed repairs release recoverypending budget and allow later repairs of the same part", async function testCompletedRepairRetired() {
  let reads = 0;
  let reconciles = 0;
  let readyWait = Promise.withResolvers<void>();
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 2 },
    wanted: () => true,
    read: ({ messageID }) => {
      reads++;
      return Promise.resolve({
        id: messageID,
        role: "assistant",
        time: { created: 1 },
        parts: [],
      });
    },
    apply: () => true,
    publish: (_key, _part, _gen, state) => {
      if (state === "ready") readyWait.resolve();
    },
    reconcile: () => {
      reconciles++;
    },
    failed: () => {},
  });
  try {
    for (
      const [messageID, partID] of [["m1", "p1"], ["m2", "p2"], ["m3", "p3"], [
        "m1",
        "p1",
      ]]
    ) {
      readyWait = Promise.withResolvers<void>();
      repair.request(session, messageID, partID);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          readyWait.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(`repair did not finish for ${messageID}/${partID}`),
                ),
              200,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    assertEquals(reconciles, 0);
    assertEquals(reads, 4);
  } finally {
    await repair.stop();
  }
});
