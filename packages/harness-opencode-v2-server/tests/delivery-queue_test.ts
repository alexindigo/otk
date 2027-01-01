// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import { assert, assertEquals } from "@std/assert";
import { DeliveryObservations } from "../delivery-observations.ts";
import {
  collectStateObservationKeys,
  DeliveryQueue,
  mergeScanIntent,
  observationScanIntent,
  type ParentDeliveryState,
  retireKeysForStep,
} from "../delivery-queue.ts";

function assertOwnershipInvariant(queue: DeliveryQueue, context = ""): void {
  const refs = queue.referencedKeys();
  assertEquals(
    refs.length,
    queue.ownedKeyCount,
    `key count mismatch (${context}): refs=${JSON.stringify(refs)}`,
  );
  assertEquals(
    new Set(refs).size,
    refs.length,
    `duplicate keys owned (${context}): refs=${JSON.stringify(refs)}`,
  );
}

function memoryStorage(
  initial: Array<[string, unknown]> = [],
): { storage: Storage; data: Map<string, unknown> } {
  const data = new Map<string, unknown>(initial);
  const storage: Storage = {
    get({ key }) {
      return Promise.resolve({ value: data.get(key) });
    },
    put({ key, value }) {
      data.set(key, value);
      return Promise.resolve({});
    },
    delete({ key }) {
      data.delete(key);
      return Promise.resolve({});
    },
    scan({ prefix = "", cursor, limit = 100 }) {
      const sorted = [...data]
        .filter(([key]) =>
          key.startsWith(prefix) && (cursor === undefined || key > cursor)
        )
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const slice = sorted.slice(0, limit);
      return Promise.resolve({
        items: slice.map(([key, value]) => ({ key, value })),
        ...(sorted.length > limit ? { cursor: slice.at(-1)![0] } : {}),
      });
    },
    batch({ writes }) {
      for (const write of writes) {
        if (write.kind === "put") data.set(write.key, write.value);
        else data.delete(write.key);
      }
      return Promise.resolve({});
    },
  };
  return { storage, data };
}

Deno.test("delivery-queue pure helpers merge intents, collect keys, and select retire keys", () => {
  assertEquals(mergeScanIntent("check", "check"), "check");
  assertEquals(mergeScanIntent("check", "tail"), "tail");
  assertEquals(mergeScanIntent("tail", "check"), "tail");
  assertEquals(mergeScanIntent("tail", "full"), "full");
  assertEquals(mergeScanIntent("full", "check"), "full");

  assertEquals(observationScanIntent({}), "check");
  assertEquals(observationScanIntent({ refresh: true }), "tail");
  assertEquals(observationScanIntent({ full: true }), "full");
  assertEquals(observationScanIntent({ refresh: true, full: true }), "full");

  const retireState: ParentDeliveryState = {
    kind: "retire",
    observations: ["k1", "k2"],
    ticket: 1,
  };
  assertEquals(collectStateObservationKeys(retireState), ["k1", "k2"]);

  const activeState: ParentDeliveryState = {
    kind: "active",
    witnesses: new Map([
      ["w1", { witness: { id: "m1" }, observations: ["k1"], ticket: 1 }],
    ]),
    inFlight: { intent: "tail", after: "scan", observations: ["k2"] },
    queued: { intent: "full", observations: ["k3"], ticket: 2 },
  };
  assertEquals(collectStateObservationKeys(activeState), ["k1", "k2", "k3"]);

  const witnessStep = {
    epoch: 0,
    kind: "witness" as const,
    parentID: "opcv2-p",
    witnessKey: '["m1",null]',
    witness: { id: "m1" },
    observations: ["k1"],
    ticket: 1,
  };
  assertEquals(
    retireKeysForStep(witnessStep, { witnessOutcome: "joined" }),
    ["k1"],
  );
  assertEquals(
    retireKeysForStep(witnessStep, { witnessOutcome: "non_delivery" }),
    ["k1"],
  );
  assertEquals(
    retireKeysForStep(witnessStep, { witnessOutcome: "missing" }),
    [],
  );
  assertEquals(
    retireKeysForStep(witnessStep, { witnessOutcome: "pending" }),
    [],
  );
  assertEquals(
    retireKeysForStep(witnessStep, {
      after: "retire",
      witnessOutcome: "joined",
    }),
    [],
  );

  const scanStep = {
    epoch: 0,
    kind: "scan" as const,
    parentID: "opcv2-p",
    intent: "tail" as const,
    observations: ["k2"],
    fromQueued: true,
    ticket: 2,
  };
  assertEquals(retireKeysForStep(scanStep, { after: "scan" }), []);
  assertEquals(retireKeysForStep(scanStep, {}), ["k2"]);
});

Deno.test("DeliveryQueue maintains total key-ownership invariant across witness-first, coalescing, overflow, retire, fail, concurrent commit, and clear", async () => {
  const signal = new AbortController().signal;
  const pA = "opcv2-ses_a" as SessionID;
  const pB = "opcv2-ses_b" as SessionID;
  const { storage, data } = memoryStorage();
  const obs = new DeliveryObservations(() => storage);
  const queue = new DeliveryQueue(2);

  // Enqueue scan for pA and witnesses + plain check + overflow for pB.
  await obs.remember({ parentID: pA, refresh: true }, signal);
  await obs.remember({ parentID: pB, witness: { id: "m1" } }, signal);
  await obs.remember({ parentID: pB, witness: { id: "m1" } }, signal); // coalesces into m1
  await obs.remember(
    { parentID: pB, witness: { id: "m2" }, refresh: true },
    signal,
  ); // witness + explicit refresh -> key owned by queued scan, witness has []
  await obs.remember({ parentID: pB }, signal); // plain { parentID } ("check") -> coalesced with queued ("tail")
  await obs.remember({ parentID: pB, witness: { id: "m3" } }, signal); // overflows maxPending=2 -> "tail"

  const loaded = await queue.load(obs, 10, signal);
  assertEquals(loaded, { loaded: true, more: false });
  assertEquals(queue.ownedKeyCount, 6);
  assertOwnershipInvariant(queue, "after initial load");

  // peek() is pure (zero mutations) and witness-first across parents (pB witness runs before pA scan).
  const s1 = queue.peek()!;
  assert(s1.kind === "witness");
  assertEquals(s1.parentID, pB);
  assertEquals(s1.witness.id, "m1");
  assertEquals(s1.observations.length, 2);
  assertEquals(queue.peek(), s1);
  assertOwnershipInvariant(queue, "after pure peek");

  // fail(s1) preserves keys and rotates pB to tail (still witness-first so pB's witness still peeks first).
  queue.fail(s1);
  assertOwnershipInvariant(queue, "after fail");
  assertEquals(queue.ownedKeyCount, 6);

  // m1 returns "pending" -> retires nothing, moves its 2 keys into pB's queued scan with intent "tail" (never "full").
  const s1Retry = queue.peek()!;
  assert(s1Retry.kind === "witness");
  const retire1 = retireKeysForStep(s1Retry, { witnessOutcome: "pending" });
  assertEquals(retire1, []);
  queue.commit(s1Retry, { witnessOutcome: "pending" }, retire1);
  assertOwnershipInvariant(queue, "after pending witness moved to queued");
  assertEquals(queue.ownedKeyCount, 6);

  // Next peek is m2 (which has observations: [] because its key went to queued scan).
  const s2 = queue.peek()!;
  assert(s2.kind === "witness");
  assertEquals(s2.witness.id, "m2");
  assertEquals(s2.observations, []);
  queue.commit(s2, { witnessOutcome: "non_delivery" }, []);
  assertOwnershipInvariant(queue, "after non_delivery witness with empty keys");

  // Now no witnesses left; FIFO scans run (pA first since pB rotated on fail/commit).
  const sA = queue.peek()!;
  assert(sA.kind === "scan");
  assertEquals(sA.parentID, pA);
  assertEquals(sA.intent, "tail");
  assertEquals(sA.fromQueued, true);
  // Multi-page scan transitions queued -> inFlight.
  queue.commit(sA, { after: "scan" }, []);
  assertOwnershipInvariant(queue, "after pA queued -> inFlight");

  // pB scan runs next (round-robin).
  const sB = queue.peek()!;
  assert(sB.kind === "scan");
  assertEquals(sB.parentID, pB);
  assertEquals(sB.intent, "tail");
  assertEquals(sB.observations.length, 5);
  // Concurrent new observation for pB arrives BEFORE sB commits!
  await obs.remember({ parentID: pB, full: true }, signal);
  await queue.load(obs, 10, signal);
  assertOwnershipInvariant(queue, "after concurrent full load for pB");
  assertEquals(queue.ownedKeyCount, 7);

  // Commit sB (page finished for sB's 5 keys), retiring only sB.observations!
  const retireB = retireKeysForStep(sB, {});
  assertEquals(retireB.length, 5);
  await obs.retire(retireB, signal);
  queue.commit(sB, {}, retireB);
  assertOwnershipInvariant(
    queue,
    "after sB commit with concurrent full queued",
  );
  assertEquals(queue.ownedKeyCount, 2); // pA's 1 inFlight key + pB's 1 new full key

  // Concurrent markRetired(pA) while pA has inFlight key + new direct witness.
  queue.enqueueDirect(pA, [{ id: "m_direct" }], "tail");
  assertOwnershipInvariant(queue, "after enqueueDirect on pA");
  queue.markRetired(pA);
  assertOwnershipInvariant(
    queue,
    "after markRetired moves all pA keys to retire",
  );
  // Observation arriving for already-retired pA attaches solely to retire.observations.
  await obs.remember({ parentID: pA, witness: { id: "m_late" } }, signal);
  await queue.load(obs, 10, signal);
  assertOwnershipInvariant(queue, "after late observation for retired pA");
  assertEquals(queue.ownedKeyCount, 3);

  // Drain pA's retire step (head of FIFO after pB rotated) and pB's full scan.
  const sARetire = queue.peek()!;
  assert(sARetire.kind === "retire");
  assertEquals(sARetire.parentID, pA);
  assertEquals(sARetire.observations.length, 2);
  const retireARet = retireKeysForStep(sARetire, {});
  await obs.retire(retireARet, signal);
  queue.commit(sARetire, {}, retireARet);
  assertOwnershipInvariant(queue, "after pA retire completes");

  const sBFull = queue.peek()!;
  assert(sBFull.kind === "scan");
  assertEquals(sBFull.parentID, pB);
  assertEquals(sBFull.intent, "full");
  const retireBFull = retireKeysForStep(sBFull, {});
  await obs.retire(retireBFull, signal);
  queue.commit(sBFull, {}, retireBFull);
  assertOwnershipInvariant(queue, "after full drain");

  assertEquals(queue.size, 0);
  assertEquals(queue.ownedKeyCount, 0);
  assertEquals(queue.highWaterKey, undefined);
  assertEquals(queue.needsVerification, true);
  assertEquals(data.size, 0);

  // Verification load clears needsVerification.
  assertEquals(await queue.load(obs, 10, signal), {
    loaded: false,
    more: false,
  });
  assertEquals(queue.highWaterKey, undefined);
  assertEquals(queue.needsVerification, false);

  // Epoch fencing: clear() invalidates in-flight peek/commit/fail.
  await obs.remember({ parentID: pA, refresh: true }, signal);
  await queue.load(obs, 10, signal);
  const staleStep = queue.peek()!;
  queue.clear();
  assertEquals(queue.size, 0);
  assertEquals(queue.ownedKeyCount, 0);
  assertEquals(queue.highWaterKey, undefined);
  assertEquals(queue.needsVerification, false);
  queue.fail(staleStep);
  queue.commit(staleStep, {}, staleStep.observations);
  assertOwnershipInvariant(queue, "after stale commit/fail post-clear");
});

Deno.test("DeliveryQueue enforces strict highWaterKey and needsVerification invariant on empty and invalid-only pages", async () => {
  const signal = new AbortController().signal;
  const pA = "opcv2-ses_a" as SessionID;

  // 1. Empty store keeps highWaterKey undefined and needsVerification false.
  {
    const { storage } = memoryStorage();
    const obs = new DeliveryObservations(() => storage);
    const queue = new DeliveryQueue(4);
    assertEquals(await queue.load(obs, 2, signal), {
      loaded: false,
      more: false,
    });
    assertEquals(queue.highWaterKey, undefined);
    assertEquals(queue.needsVerification, false);
  }

  // 2. Single page of invalid-only keys retires them and leaves highWaterKey undefined.
  {
    const { storage, data } = memoryStorage([
      ["native.delivery.bad1", { broken: true }],
      ["native.delivery.bad2", "nope"],
    ]);
    const obs = new DeliveryObservations(() => storage);
    const queue = new DeliveryQueue(5);
    assertEquals(await queue.load(obs, 5, signal), {
      loaded: true,
      more: false,
    });
    assertEquals(data.size, 0);
    assertEquals(queue.highWaterKey, undefined);
    assertEquals(queue.needsVerification, false);
  }

  // 3. Multi-page invalid-only keys advance via page.cursor, then reset highWaterKey and verify from start.
  {
    const { storage, data } = memoryStorage([
      ["native.delivery.bad1", { broken: true }],
      ["native.delivery.bad2", { broken: true }],
      ["native.delivery.bad3", { broken: true }],
    ]);
    const obs = new DeliveryObservations(() => storage);
    const queue = new DeliveryQueue(4);
    const p1 = await queue.load(obs, 2, signal);
    assertEquals(p1, { loaded: true, more: true });
    assertEquals(queue.highWaterKey, "native.delivery.bad2");
    assertEquals(queue.needsVerification, true);

    const p2 = await queue.load(obs, 2, signal);
    assertEquals(p2, { loaded: true, more: false });
    assertEquals(data.size, 0);
    assertEquals(queue.highWaterKey, undefined);
    assertEquals(queue.needsVerification, true);

    const p3 = await queue.load(obs, 2, signal);
    assertEquals(p3, { loaded: false, more: false });
    assertEquals(queue.highWaterKey, undefined);
    assertEquals(queue.needsVerification, false);
  }

  // 4. Active queue never advances highWaterKey onto trailing invalid-only keys when page.cursor is undefined.
  {
    const { storage } = memoryStorage([
      ["native.delivery.a_valid", { parentID: pA, refresh: true }],
      ["native.delivery.z_invalid", { broken: true }],
    ]);
    const obs = new DeliveryObservations(() => storage);
    const queue = new DeliveryQueue(4);
    await queue.load(obs, 10, signal);
    assertEquals(queue.highWaterKey, "native.delivery.a_valid");
    assert(queue.highWaterKey !== "native.delivery.z_invalid");
    assertOwnershipInvariant(
      queue,
      "invalid key must not pollute highWaterKey",
    );
  }
});
