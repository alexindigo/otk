// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import {
  type RepairTarget,
  TranscriptRepair,
} from "../../../../core/reports/transcript-repair.ts";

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

Deno.test("pure message repair retires immediately on delivery, supersedes cleanly, and clears deferred on terminal", async function testMessageRepairLifecycle() {
  const targets: (RepairTarget | undefined)[] = [];
  let reads = 0;
  let reconciles = 0;
  const gate = Promise.withResolvers<MessageFact>();
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 4 },
    wanted: () => true,
    read: ({ messageID }) => {
      reads++;
      if (messageID === "m-superseded") return gate.promise;
      return Promise.resolve({
        id: messageID,
        role: "assistant",
        time: { created: 1 },
        parts: [],
      });
    },
    apply: (_key, _fact, target) => {
      targets.push(target);
      return true;
    },
    settled: (fact) => fact.time.completed !== undefined,
    publish: () => {},
    reconcile: () => {
      reconciles++;
    },
    failed: () => {},
  });
  try {
    // 1. Acquired pure non-terminal message repair retires immediately (no lingering checkpointed state).
    repair.requestMessage(session, "m-pure");
    assertEquals(repair.has(session, "m-pure"), true);
    assertEquals(reads, 0);
    await drainReads();
    assertEquals(reads, 1);
    assertEquals(targets, [{ kind: "message" }]);
    assertEquals(repair.has(session, "m-pure"), false);

    // 2. Subsequent part gap on same message is NOT frozen by stale checkpointed entry.
    repair.requestReported(session, "m-pure", "p1");
    await drainReads();
    assertEquals(reads, 2);
    assertEquals(targets[1]?.kind, "parts");
    assertEquals(repair.has(session, "m-pure"), true);

    // 3. supersedeMessage cancels a pure message repair before admission, leaving part repairs intact.
    repair.requestMessage(session, "m-superseded");
    assertEquals(repair.has(session, "m-superseded"), true);
    repair.supersedeMessage(session, "m-superseded");
    assertEquals(repair.has(session, "m-superseded"), false);
    repair.supersedeMessage(session, "m-pure");
    assertEquals(repair.has(session, "m-pure"), true);

    // 4. terminal() clears deferred and admits synchronously without waiting for microtask.
    repair.requestMessage(session, "m-term");
    assertEquals(reads, 2);
    repair.terminal(session, "m-term");
    assertEquals(reads, 3);
    await drainReads();
    assertEquals(repair.has(session, "m-term"), false);
    assertEquals(reconciles, 0);
  } finally {
    gate.resolve({
      id: "m-superseded",
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    await repair.stop();
  }
});

Deno.test("first reported part shares the pure message repair pending slot", async function testMessageRepairPendingSlot() {
  let reconciles = 0;
  let reads = 0;
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 1 },
    wanted: () => true,
    read: () => {
      reads++;
      return Promise.resolve(undefined);
    },
    apply: () => true,
    publish: () => {},
    reconcile: () => {
      reconciles++;
    },
    failed: () => {},
  });
  try {
    repair.requestMessage(session, "m");
    repair.requestReported(session, "m", "p1");
    assertEquals(reads, 0);
    assertEquals(reconciles, 0);
    assertEquals(repair.has(session, "m"), true);
    assertEquals(repair.snapshot(session).map(({ partID }) => partID), ["p1"]);
    repair.requestReported(session, "m", "p2");
    assertEquals(reconciles, 1);
    assertEquals(repair.has(session, "m"), false);
    await drainReads();
    assertEquals(reads, 0);
  } finally {
    await repair.stop();
  }
});

Deno.test("mid-read keyed part gap upgrades pure message repair and re-admits a part-scoped read", async function testMidReadKeyedUpgrade() {
  const firstRead = Promise.withResolvers<MessageFact>();
  const secondRead = Promise.withResolvers<MessageFact>();
  const targets: (RepairTarget | undefined)[] = [];
  let reads = 0;
  const repair = new TranscriptRepair({
    policy: { recoveryconcurrency: 1, recoverypending: 4 },
    wanted: () => true,
    read: () => {
      reads++;
      return reads === 1 ? firstRead.promise : secondRead.promise;
    },
    apply: (_key, _fact, target) => {
      targets.push(target);
      return true;
    },
    settled: (fact) => fact.time.completed !== undefined,
    publish: () => {},
    reconcile: () => {},
    failed: () => {},
  });
  try {
    repair.requestMessage(session, "m1");
    await drainReads();
    assertEquals(reads, 1);

    // Keyed part gap arrives while the message read is in flight.
    repair.requestReported(session, "m1", "p1");
    firstRead.resolve({
      id: "m1",
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    await drainReads();
    assertEquals(targets[0], { kind: "message" });
    assertEquals(reads, 2);

    secondRead.resolve({
      id: "m1",
      role: "assistant",
      time: { created: 1, completed: 2 },
      parts: [{ id: "p1", kind: "text", text: "ok" }],
    });
    await drainReads();
    assertEquals(targets[1]?.kind, "parts");
    assertEquals(
      targets[1]?.kind === "parts" ? [...targets[1].parts] : [],
      ["p1"],
    );
    assertEquals(repair.has(session, "m1"), false);
  } finally {
    firstRead.resolve({
      id: "m1",
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    secondRead.resolve({
      id: "m1",
      role: "assistant",
      time: { created: 1, completed: 2 },
      parts: [],
    });
    await repair.stop();
  }
});

Deno.test("requestMessage joined by unkeyed request (pre-read and mid-read) transitions to unkeyed without looping", async function testMessagePlusUnkeyedNoLoop() {
  for (const timing of ["pre-read", "mid-read"] as const) {
    const first = Promise.withResolvers<MessageFact>();
    const second = Promise.withResolvers<MessageFact>();
    const targets: (RepairTarget | undefined)[] = [];
    let reads = 0;
    const repair = new TranscriptRepair({
      policy: { recoveryconcurrency: 1, recoverypending: 4 },
      wanted: () => true,
      read: () => {
        reads++;
        if (reads === 1) return first.promise;
        if (reads === 2) return second.promise;
        throw new Error(`unexpected extra read #${reads} in ${timing}`);
      },
      apply: (_key, _fact, target) => {
        targets.push(target);
        return true;
      },
      settled: (fact) => fact.time.completed !== undefined,
      publish: () => {},
      reconcile: () => {},
      failed: () => {},
    });
    try {
      repair.requestMessage(session, "m1");
      if (timing === "pre-read") {
        repair.request(session, "m1", "p1");
        assertEquals(reads, 1);
        first.resolve({
          id: "m1",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p1", kind: "text", text: "partial" }],
        });
        await drainReads();
        assertEquals(targets, [{ kind: "unkeyed" }]);
        assertEquals(reads, 1);
        assertEquals(repair.has(session, "m1"), true);
        // Checkpointed unkeyed repair waits cleanly for terminal edge without looping.
        repair.terminal(session, "m1");
        assertEquals(reads, 2);
        second.resolve({
          id: "m1",
          role: "assistant",
          time: { created: 1, completed: 2 },
          parts: [{ id: "p1", kind: "text", text: "final" }],
        });
        await drainReads();
        assertEquals(targets, [{ kind: "unkeyed" }, { kind: "unkeyed" }]);
        assertEquals(repair.has(session, "m1"), false);
      } else {
        await drainReads();
        assertEquals(reads, 1);
        repair.request(session, "m1", "p1");
        first.resolve({
          id: "m1",
          role: "assistant",
          time: { created: 1 },
          parts: [],
        });
        await drainReads();
        assertEquals(targets, [{ kind: "message" }]);
        assertEquals(reads, 2);
        second.resolve({
          id: "m1",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p1", kind: "text", text: "checkpoint" }],
        });
        await drainReads();
        assertEquals(targets, [{ kind: "message" }, { kind: "unkeyed" }]);
        assertEquals(reads, 2);
        assertEquals(repair.has(session, "m1"), true);
      }
    } finally {
      first.resolve({
        id: "m1",
        role: "assistant",
        time: { created: 1 },
        parts: [],
      });
      second.resolve({
        id: "m1",
        role: "assistant",
        time: { created: 1, completed: 2 },
        parts: [],
      });
      await repair.stop();
    }
  }
});

Deno.test("failed pure messageBody repair retires work and calls reconcile", async function testFailedPureMessageRepair() {
  for (const failure of ["missing", "throw"] as const) {
    let reconciles = 0;
    let failures = 0;
    const states: string[] = [];
    const repair = new TranscriptRepair({
      policy: { recoveryconcurrency: 1, recoverypending: 4 },
      wanted: () => true,
      read: () => {
        if (failure === "throw") {
          return Promise.reject(new Error("read failed"));
        }
        return Promise.resolve(undefined);
      },
      apply: () => true,
      settled: () => false,
      publish: (_key, _part, _gen, state) => {
        states.push(state);
      },
      reconcile: () => {
        reconciles++;
      },
      failed: () => {
        failures++;
      },
    });
    try {
      repair.requestMessage(session, "m-fail");
      await drainReads();
      assertEquals(repair.has(session, "m-fail"), false);
      assertEquals(reconciles, 1);
      assertEquals(states, []);
      assertEquals(failures, failure === "throw" ? 1 : 0);
    } finally {
      await repair.stop();
    }
  }
});
