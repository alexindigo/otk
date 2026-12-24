// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  coverageOnlyDirty,
  digestJobKeys,
  limitDigestJobKeys,
  mergeDigestJobKeys,
  mergeSequenceCoverage,
  sequenceDirty,
} from "../digest.ts";
import type { DigestJob } from "../digest.ts";
import { admittedKeys, DigestScheduler } from "../digest-scheduler.ts";
import { test } from "../../../tests/support/resources.ts";

Deno.test("sequence coverage joins adjacent ranges and keeps the lower one across a gap", () => {
  assertEquals(mergeSequenceCoverage(undefined, undefined), undefined);
  assertEquals(mergeSequenceCoverage({ from: 3, through: 4 }, undefined), {
    from: 3,
    through: 4,
  });
  assertEquals(
    mergeSequenceCoverage({ from: 3, through: 4 }, { from: 5, through: 5 }),
    { from: 3, through: 5 },
  );
  assertEquals(
    mergeSequenceCoverage({ from: 5, through: 9 }, { from: 3, through: 6 }),
    { from: 3, through: 9 },
  );
  assertEquals(
    mergeSequenceCoverage({ from: 3, through: 4 }, { from: 6, through: 6 }),
    { from: 3, through: 4 },
    "a hole at 5 never certifies 6",
  );
  assertEquals(
    mergeSequenceCoverage({ from: 8, through: 8 }, { from: 3, through: 4 }),
    { from: 3, through: 4 },
  );
});

Deno.test("an empty key list stays targeted only while it carries coverage", () => {
  const sequence = { from: 2, through: 2 };
  assertEquals(digestJobKeys(undefined), {});
  assertEquals(digestJobKeys({ messages: [] }), {});
  assertEquals(digestJobKeys({ messages: [], sequence }), {
    messages: [],
    sequence,
  });
  assertEquals(digestJobKeys({ messages: ["a", "a", "b"] }), {
    messages: ["a", "b"],
  });
  assertEquals(limitDigestJobKeys({ messages: ["a", "b"] }, 1), {});
  assertEquals(limitDigestJobKeys({ messages: ["a"] }, 1), { messages: ["a"] });
  assertEquals(admittedKeys({}), { messages: undefined });
  assertEquals(admittedKeys({ messages: [], sequence }), {
    messages: [],
    sequence,
  });
});

Deno.test("coalesced keys keep coverage unless either side needs full reconciliation", () => {
  const a = { messages: ["a"], sequence: { from: 3, through: 3 } };
  const b = { messages: [], sequence: { from: 4, through: 4 } };
  assertEquals(mergeDigestJobKeys(a, b, 8), {
    messages: ["a"],
    sequence: { from: 3, through: 4 },
  });
  assertEquals(mergeDigestJobKeys(a, { messages: ["c"] }, 8), {
    messages: ["a", "c"],
    sequence: { from: 3, through: 3 },
  }, "extra keys never weaken coverage");
  assertEquals(mergeDigestJobKeys(a, {}, 8), {}, "a full job drops coverage");
  assertEquals(mergeDigestJobKeys(a, { messages: [] }, 8), {});
  assertEquals(mergeDigestJobKeys(a, { messages: ["b", "c"] }, 2), {});
});

Deno.test("a reported event range becomes a coverage-only dirty session", () => {
  const dirty = sequenceDirty({ session: "s", from: 4, through: 6 });
  assertEquals(dirty, {
    sessionID: "s",
    revision: 0,
    reason: "messages",
    messages: [],
    sequence: { from: 4, through: 6 },
  });
  assertEquals(coverageOnlyDirty(dirty), true);
  assertEquals(coverageOnlyDirty({ ...dirty, messages: ["a"] }), false);
  assertEquals(coverageOnlyDirty({ messages: [] }), false);
});

test("the scheduler carries contiguous coverage and drops it with the key list", async () => {
  const scheduler = new DigestScheduler({
    idlems: 20,
    parallel: 3,
    background: false,
    batch: 100,
    slicems: 8,
    cpu: 1,
    memoryreserve: 100,
    maxpending: 4,
    publishrows: 64,
    retryms: 10,
    busyms: 100,
  }, {
    now: () => 100,
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const seen: Pick<DigestJob, "messages" | "sequence">[] = [];
  scheduler.register({
    identity: "keys",
    close() {},
    catalog: () => Promise.resolve({ entries: [], authoritative: false }),
    detail: () => Promise.reject(new Error("unused")),
    step(job) {
      seen.push({ messages: job.messages, sequence: job.sequence });
      return Promise.resolve(undefined);
    },
  });
  const identity = { provider: "keys", sessionID: "s", updated: 1 };
  const dirty = (messages: string[], from?: number) => ({
    sessionID: "s",
    reason: "messages" as const,
    revision: 1,
    messages,
    ...(from === undefined ? {} : { sequence: { from, through: from } }),
  });
  const drain = async () => {
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
  };
  try {
    scheduler.enqueue(identity, "background", dirty(["a"]));
    scheduler.enqueue(identity, "background", dirty([], 5));
    scheduler.enqueue(identity, "background", dirty([], 6));
    scheduler.enqueue(identity, "background", dirty(["b"], 8));
    await drain();
    scheduler.enqueue(identity, "background", dirty([], 9));
    scheduler.enqueue(identity, "background");
    await drain();
    assertEquals(seen, [
      { messages: ["a", "b"], sequence: { from: 5, through: 6 } },
      { messages: undefined, sequence: undefined },
    ]);
  } finally {
    await scheduler.stop();
  }
});
