// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  compareDigestJobOrder,
  type DigestJobOrderKey,
  type DigestPolicy,
  digestRowFloor,
  DigestScheduler,
} from "@otk/harness";
import { test } from "../../../tests/support/resources.ts";

const policy: DigestPolicy = {
  idlems: 20,
  parallel: 3,
  background: false,
  batch: 100,
  slicems: 8,
  cpu: 0.25,
  memoryreserve: 100,
  maxpending: 2,
  publishrows: 64,
  retryms: 10,
  busyms: 100,
};
test("helper requests during a running pass coalesce into one follow-up without overlapping", async () => {
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, maxpending: 128 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  const release = Promise.withResolvers<void>();
  const seen: { revision: number; messages?: string[] }[] = [];
  let active = 0, peak = 0;
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    async step(job, _budget, _signal, execution) {
      active++;
      peak = Math.max(peak, active);
      seen.push({ revision: job.revision, messages: job.messages });
      try {
        if (seen.length === 1) await execution.wait(release.promise, "io");
      } finally {
        active--;
      }
      return undefined;
    },
  });
  const identity = {
    provider: "test-v1",
    sessionID: "child",
    updated: 1,
    projection: "helper" as const,
  };
  try {
    scheduler.enqueue(identity, "background", {
      sessionID: "child",
      reason: "helper",
      revision: 1,
      messages: ["m0"],
    });
    await scheduler.tick();
    assertEquals(seen.length, 1);
    for (let n = 1; n <= 20; n++) {
      scheduler.enqueue(identity, "visible", {
        sessionID: "child",
        reason: "helper",
        revision: n + 1,
        messages: [`m${n}`],
      });
    }
    assertEquals(scheduler.queued, 1);
    assertEquals(await scheduler.tick(), false);
    assertEquals(seen.length, 1);
    release.resolve();
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(peak, 1);
    assertEquals(seen, [
      { revision: 1, messages: ["m0"] },
      { revision: 21, messages: Array.from({ length: 21 }, (_, n) => `m${n}`) },
    ]);
    for (let n = 0; n < 100; n++) assertEquals(await scheduler.tick(), false);
  } finally {
    release.resolve();
    await scheduler.stop();
  }
});

test("clock-measured running work adapts row quota without an explicit external charge", async () => {
  let now = 0;
  const rows: number[] = [];
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    now: () => now,
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  scheduler.register({
    identity: "clock-work",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(_job, budget, _signal, execution) {
      rows.push(budget.rows);
      execution.rows?.(budget.rows);
      now += 10 * budget.rows;
      return Promise.resolve(rows.length < 3 ? "next" : undefined);
    },
  });
  scheduler.enqueue(
    { provider: "clock-work", sessionID: "one", updated: 1 },
    "background",
  );
  try {
    while (await scheduler.tick()) { /* drain the three finite slices */ }
    assertEquals(rows, [100, 13, 13]);
  } finally {
    await scheduler.stop();
  }
});

test("live work measurement excludes a held I/O wait and is not counted twice on release", async () => {
  let now = 0, measured = () => -1;
  const samples: number[] = [], release = Promise.withResolvers<void>();
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    now: () => now,
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const pending = scheduler.execute(
    async (_signal, execution) => {
      measured = () => execution.workms;
      now += 3;
      samples.push(execution.workms);
      await execution.wait(release.promise, "io");
      now += 2;
      samples.push(execution.workms);
    },
    new AbortController().signal,
    "visible",
  );
  try {
    await scheduler.tick();
    now += 100;
    release.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (await scheduler.tick()) {
      /* resume the ready admitted continuation */
    }
    await pending;
    assertEquals(samples, [3, 5]);
    assertEquals(measured(), 5);
  } finally {
    release.resolve();
    await scheduler.stop();
    await Promise.allSettled([pending]);
  }
});
test("requested visible reads precede optional attention batches after idle opens", async () => {
  const seen: string[] = [];
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    now: () => 100,
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(`backfill:${job.sessionID}`);
      return Promise.resolve(undefined);
    },
  });
  for (let n = 0; n < 2; n++) {
    scheduler.enqueue(
      { provider: "test-v1", sessionID: String(n), updated: n },
      "attention",
    );
  }
  const requested = scheduler.execute(
    () => {
      seen.push("requested");
      return Promise.resolve();
    },
    new AbortController().signal,
    "visible",
  );
  try {
    while (await scheduler.tick()) { /* drain this finite workload */ }
    await requested;
    assertEquals(seen[0], "requested");
    assertEquals(
      seen.filter((value) => value.startsWith("backfill:")).length,
      2,
    );
  } finally {
    await scheduler.stop();
    await Promise.allSettled([requested]);
  }
});
test("requested visible continuations resume before optional attention continuations", async () => {
  const seen: string[] = [],
    ready = Promise.withResolvers<void>(),
    idle = Promise.withResolvers<void>();
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    now: () => 100,
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const requested = scheduler.execute(
    async (_signal, execution) => {
      seen.push("requested:start");
      await execution.wait(ready.promise, "io");
      seen.push("requested:resume");
    },
    new AbortController().signal,
    "visible",
  );
  await scheduler.tick();
  const optional = scheduler.execute(
    async (_signal, execution) => {
      seen.push("backfill:start");
      await execution.wait(idle.promise, "io");
      seen.push("backfill:resume");
    },
    new AbortController().signal,
    "attention",
    false,
    false,
    true,
  );
  await scheduler.tick();
  try {
    ready.resolve();
    idle.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (await scheduler.tick()) { /* readiness has entered both queues */ }
    await Promise.all([requested, optional]);
    assertEquals(seen, [
      "requested:start",
      "backfill:start",
      "requested:resume",
      "backfill:resume",
    ]);
  } finally {
    ready.resolve();
    idle.resolve();
    await scheduler.stop();
    await Promise.allSettled([requested, optional]);
  }
});
test("model warm-up and backfill wait for both the first page and request silence", async () => {
  let now = 0;
  const started: string[] = [];
  const held = Promise.withResolvers<void>();
  const promotion = new AbortController();
  const waiting = new AbortController();
  let wake: (() => void) | undefined;
  const scheduler = new DigestScheduler({ ...policy, cpu: 1, parallel: 1 }, {
    now: () => now,
    freeMemory: () => 1000,
    wake: () => wake?.(),
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      ),
  });
  scheduler.requested();
  const read = (name: string, promotion?: AbortSignal) =>
    scheduler.execute(
      async (signal, execution) => {
        started.push(name);
        if (name === "models A") {
          await execution.wait(held.promise, "io");
          assertEquals(execution.priority, "interactive");
          assertEquals(signal.aborted, false);
        } else if (name === "models demand") {
          assertEquals(execution.priority, "interactive");
        }
      },
      new AbortController().signal,
      "background",
      true,
      false,
      true,
      promotion,
    );
  const reads = [
    read("models A", promotion.signal),
    read("models demand", waiting.signal),
    read("models B"),
    read("backfill"),
  ];
  const tick = async () => {
    while (await scheduler.tick()) { /* drain ready turns */ }
  };
  try {
    await tick();
    assertEquals(started, [], "no view does not bypass silence");
    scheduler.setScope("viewer", { sessions: [] });
    await tick();
    assertEquals(started, [], "an empty view does not bypass silence");
    scheduler.setScope("viewer", { sessions: [], pendingPage: true });
    now = policy.idlems;
    await tick();
    assertEquals(
      started,
      [],
      "request silence is not enough with a pending page",
    );
    scheduler.requested();
    const idleDeadline = now + policy.idlems;
    now++;
    scheduler.setScope("viewer", { sessions: [], pendingPage: false });
    now = idleDeadline - 1;
    await tick();
    assertEquals(started, [], "a settled page does not bypass request silence");
    now = idleDeadline;
    await tick();
    assertEquals(started, ["models A"]);
    promotion.abort();
    scheduler.interruptIO();
    await tick();
    assertEquals(started, ["models A"]);
    waiting.abort();
    // Promotion first wakes the scheduler synchronously. Wait for the second
    // wake, when the capacity waiter has queued its interactive continuation.
    const queued = Promise.withResolvers<void>();
    wake = queued.resolve;
    await queued.promise;
    wake = undefined;
    await tick();
    assertEquals(
      started,
      ["models A", "models demand"],
      "demand bypasses a full optional batch budget",
    );
    held.resolve();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await tick();
    await tick();
    assertEquals(started, [
      "models A",
      "models demand",
      "models B",
      "backfill",
    ]);
    scheduler.setScope("viewer", { sessions: [] });
    reads.push(read("models C"));
    await tick();
    assertEquals(started, [
      "models A",
      "models demand",
      "models B",
      "backfill",
      "models C",
    ]);
    await Promise.all(reads);
  } finally {
    held.resolve();
    const settled = Promise.allSettled(reads);
    await scheduler.stop();
    await settled;
  }
});

test("optional transient reads share the idle and parallel entry-batch budget", async () => {
  let now = 0, starts = 0;
  const release = Promise.withResolvers<void>();
  const scheduler = new DigestScheduler({ ...policy, cpu: 1, parallel: 2 }, {
    now: () => now,
    freeMemory: () => 1000,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      ),
  });
  scheduler.requested();
  const reads = Array.from(
    { length: 4 },
    () =>
      scheduler.execute(
        async (_signal, execution) => {
          starts++;
          await execution.wait(release.promise, "io");
        },
        new AbortController().signal,
        "background",
        true,
        false,
        true,
      ),
  );
  try {
    while (await scheduler.tick()) { /* idle gate parks speculation */ }
    assertEquals(starts, 0);
    now = 20;
    while (await scheduler.tick()) { /* only two admitted I/O lifetimes */ }
    assertEquals(starts, 2);
    scheduler.requested();
    release.resolve();
    await Promise.resolve();
    while (await scheduler.tick()) { /* admitted settlement drains */ }
    assertEquals(starts, 2);
    now = 40;
    while (await scheduler.tick()) { /* successor batches now eligible */ }
    await Promise.all(reads);
    assertEquals(starts, 4);
  } finally {
    release.resolve();
    await scheduler.stop();
    await Promise.allSettled(reads);
  }
});
test("high membership upgrades normal work, yields one batch at a break and retires before source discovery", async () => {
  let now = 0;
  const seen: string[] = [];
  const scheduler = new DigestScheduler({ ...policy, cpu: 1, parallel: 1 }, {
    now: () => now,
    freeMemory: () => 1000,
    sleep: (_ms, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      ),
    discover: () => {
      seen.push("source");
      return Promise.resolve(false);
    },
  });
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(`${job.sessionID}:${job.cursor ?? "newest"}`);
      if (job.sessionID === "high" && !job.cursor) {
        scheduler.requested();
        return Promise.resolve("older");
      }
      return Promise.resolve(undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "normal", updated: 100 },
    "attention",
  );
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "high", updated: 1 },
    "background",
  );
  scheduler.promote({
    provider: "test-v1",
    sessionID: "high",
    updated: 1,
    backfill: "high",
  }, "background");
  while (await scheduler.tick()) { /* one batch, then a client break */ }
  assertEquals(seen, ["high:newest"]);
  assertEquals(scheduler.queued, 2);
  now = 20;
  while (
    await scheduler.tick()
  ) { /* drain memberships, then bounded discovery */ }
  assertEquals(seen, ["high:newest", "high:older", "normal:newest", "source"]);
  assertEquals(scheduler.queued, 0);
  await scheduler.stop();
});
test("requests gate promoted idle batches, bound waiting admission and preempt at the next chunk", async () => {
  let now = 0;
  const sleeps: { at: number; signal: AbortSignal; resolve(): void }[] = [];
  const scheduler = new DigestScheduler({ ...policy, cpu: 1, parallel: 2 }, {
    freeMemory: () => 1000,
    now: () => now,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        sleeps.push({ at: now + ms, signal, resolve });
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  });
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    async step(job, _budget, _signal, execution) {
      seen.push(`${job.sessionID}:${job.cursor ?? "first"}`);
      if (!job.cursor) await execution.wait(release.promise, "io");
      return job.cursor ? undefined : "next";
    },
  });
  for (let i = 0; i < 4; i++) {
    scheduler.enqueue(
      { provider: "test-v1", sessionID: String(i), updated: i },
      "attention",
    );
  }
  for (now = 0; now < 100; now += 10) {
    scheduler.requested();
    assertEquals(await scheduler.tick(), false);
  }
  now = 109;
  assertEquals(await scheduler.tick(), false);
  now = 110;
  for (const sleep of sleeps) {
    if (sleep.at <= now && !sleep.signal.aborted) sleep.resolve();
  }
  while (await scheduler.tick()) { /* admit bounded waiting batches */ }
  assertEquals(seen, ["3:first", "2:first"]);
  scheduler.requested();
  const requested = scheduler.execute(
    () => {
      seen.push("requested");
      return Promise.resolve();
    },
    new AbortController().signal,
    "visible",
  );
  await scheduler.tick();
  await requested;
  release.resolve();
  await Promise.resolve();
  while (await scheduler.tick()) { /* admitted cleanup drains only */ }
  assertEquals(seen, ["3:first", "2:first", "requested"]);
  now += 20;
  while (await scheduler.tick()) { /* resume cursors */ }
  assertEquals(scheduler.queued, 0);
  await scheduler.stop();
});
test("an admitted idle discovery read drains settlement after ingress while its successor remains parked", async () => {
  let now = 0, starts = 0, settled = false;
  let changed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const scheduler = new DigestScheduler({ ...policy, cpu: 1, parallel: 1 }, {
    now: () => now,
    freeMemory: () => 1000,
    wake: () => changed.resolve(),
    sleep: (_ms, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      ),
    discover: async (_signal, execution) => {
      starts++;
      await execution.wait(release.promise, "io");
      settled = true;
      return true;
    },
  });
  while (await scheduler.tick()) { /* admit one source slice */ }
  assertEquals(starts, 1);
  scheduler.requested();
  changed = Promise.withResolvers<void>();
  release.resolve();
  await changed.promise;
  while (await scheduler.tick()) { /* admitted cleanup drains */ }
  assertEquals(settled, true);
  assertEquals(starts, 1);
  now = 20;
  await scheduler.stop();
});
test("upgrading active normal metadata to high does not invalidate its completing batch", async () => {
  let starts = 0, changed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
    wake: () => changed.resolve(),
  });
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    async step(_job, _budget, _signal, execution) {
      starts++;
      await execution.wait(release.promise);
      return undefined;
    },
  });
  const identity = { provider: "test-v1", sessionID: "one", updated: 1 };
  scheduler.enqueue(identity, "background");
  while (await scheduler.tick()) { /* bounded read is waiting */ }
  assertEquals(
    scheduler.promote({ ...identity, backfill: "high" }, "attention"),
    true,
  );
  changed = Promise.withResolvers<void>();
  release.resolve();
  await changed.promise;
  while (await scheduler.tick()) { /* finish the promoted read */ }
  assertEquals(starts, 1);
  assertEquals(scheduler.queued, 0);
  await scheduler.stop();
});

for (const background of [false, true]) {
  test(`no-viewer idle batches follow background=${background}; essential reads remain live`, async () => {
    const scheduler = new DigestScheduler({ ...policy, background, cpu: 1 }, {
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    });
    scheduler.viewers(false);
    let starts = 0;
    scheduler.register({
      identity: "test-v1",
      catalog: () => Promise.resolve({ entries: [], authoritative: true }),
      detail: () => Promise.reject(new Error("unused")),
      close() {},
      step() {
        starts++;
        return Promise.resolve(undefined);
      },
    });
    scheduler.enqueue(
      { provider: "test-v1", sessionID: "one", updated: 1 },
      "attention",
    );
    while (await scheduler.tick()) { /* idle fill */ }
    assertEquals(starts, background ? 1 : 0);
    const essential = scheduler.execute(
      () => Promise.resolve("lamp"),
      new AbortController().signal,
      "attention",
    );
    await scheduler.tick();
    assertEquals(await essential, "lamp");
    await scheduler.stop();
  });
}
test("time-budget adaptation retains the configured native-read amortization floor", async () => {
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
    now: () => 0,
  });
  const rows: number[] = [];
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    close() {},
    step(_job, budget, _signal, execution) {
      rows.push(budget.rows);
      // Expensive per-row work: the quota shrinks, but never below the floor.
      execution.rows?.(budget.rows);
      execution.charge(10 * budget.rows);
      return Promise.resolve(rows.length < 3 ? "next" : undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "floor", updated: 1 },
    "background",
  );
  while (await scheduler.tick()) { /* bounded slices */ }
  assertEquals(digestRowFloor(policy), 13);
  assertEquals(rows, [100, 13, 13]);
  await scheduler.stop();
});
test("a slow fixed-cost chunk cannot pin later work to the row floor; cheap work recovers the quota", async () => {
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
    now: () => 0,
  });
  const quotas: number[] = [];
  let phase: "fixed" | "rows" | "cheap" = "fixed", steps = 0;
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    close() {},
    step(_job, budget, _signal, execution) {
      quotas.push(budget.rows);
      // Sessions differ in size; the examined rows vary naturally.
      const examined = [budget.rows, 0, 2, Math.ceil(budget.rows / 2)][
        steps++ % 4
      ];
      execution.rows?.(examined);
      execution.charge(
        phase === "fixed"
          ? 250 // proof/commit/publication, independent of rows
          : phase === "rows"
          ? 1 + 2 * examined
          : 1 + 0.01 * examined,
      );
      return Promise.resolve(steps < 60 ? "next" : undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "fixed", updated: 1 },
    "background",
  );
  while (await scheduler.tick()) {
    if (steps === 20) phase = "rows";
    if (steps === 40) phase = "cheap";
  }
  // Once rows vary, a large fixed cost alone no longer shrinks the quota.
  assertEquals(quotas.slice(2, 20).every((rows) => rows === 100), true);
  // Expensive rows shrink it to the per-row budget (8 ms / 2 ms), not below the floor.
  assertEquals(quotas.slice(25, 40).every((rows) => rows === 13), true);
  // Cheap rows recover it.
  assertEquals(quotas.slice(-3), [100, 100, 100]);
  await scheduler.stop();
});
test("an essential read interposes between fixed-cost background chunks", async () => {
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
    now: () => 0,
  });
  const order: string[] = [];
  let steps = 0;
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    close() {},
    step(_job, budget, _signal, execution) {
      order.push(`chunk:${budget.rows}`);
      execution.rows?.(steps % 2 ? 0 : budget.rows);
      execution.charge(250);
      return Promise.resolve(++steps < 4 ? "next" : undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "bulk", updated: 1 },
    "background",
  );
  assertEquals(await scheduler.tick(), true);
  const essential = scheduler.execute(() => {
    order.push("essential");
    return Promise.resolve();
  }, new AbortController().signal);
  while (await scheduler.tick()) { /* drain */ }
  await essential;
  assertEquals(order[0], "chunk:100");
  assertEquals(order[1], "essential");
  assertEquals(order.slice(2), ["chunk:13", "chunk:100", "chunk:100"]);
  await scheduler.stop();
});
test("requested identities bypass parked idle keys and release their original optional admission after upgrade", async () => {
  let now = 0;
  const scheduler = new DigestScheduler({ ...policy, parallel: 1, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      ),
    now: () => now,
  });
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    async step(job, _budget, _signal, execution) {
      seen.push(job.sessionID);
      if (job.sessionID === "held") await execution.wait(release.promise, "io");
    },
  });
  scheduler.requested();
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "held", updated: 2 },
    "attention",
  );
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "requested", updated: 1 },
    "visible",
    undefined,
    false,
  );
  while (await scheduler.tick()) {
    /* requested work bypasses the parked heap */
  }
  assertEquals(seen, ["requested"]);
  now = policy.idlems;
  await scheduler.tick();
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "held", updated: 2 },
    "attention",
    undefined,
    false,
  );
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "next", updated: 0 },
    "background",
  );
  release.resolve();
  await Promise.resolve();
  for (let turns = 0; turns < 100 && scheduler.queued; turns++) {
    await scheduler.tick();
    await Promise.resolve(); // Completion returns admission before the next wake.
  }
  assertEquals(seen.includes("next"), true);
  assertEquals(scheduler.queued, 0);
  await scheduler.stop();
});
test("attention promotion preserves targeted message keys and does not admit a clean ready session", async () => {
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const jobs: { id: string; messages?: string[] }[] = [];
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    step: (job) => {
      jobs.push({ id: job.sessionID, messages: job.messages });
      return Promise.resolve(undefined);
    },
    close() {},
  });
  const identity = { provider: "test-v1", sessionID: "tstv1-one", updated: 1 };
  scheduler.enqueue(identity, "background", {
    sessionID: identity.sessionID,
    revision: 1,
    reason: "messages",
    messages: ["native-message"],
  });
  scheduler.enqueue(
    { ...identity, sessionID: "tstv1-newer", updated: 2 },
    "background",
  );
  const promote = Reflect.get(scheduler, "promote");
  assertEquals(
    Reflect.apply(promote, scheduler, [identity, "attention"]),
    true,
  );
  assertEquals(
    Reflect.apply(promote, scheduler, [{
      ...identity,
      sessionID: "tstv1-clean",
    }, "attention"]),
    false,
  );
  await scheduler.tick();
  assertEquals(jobs, [{
    id: identity.sessionID,
    messages: ["native-message"],
  }]);
  await scheduler.stop();
});
test("scheduler promotes coalesced identities and retains cursors while pressure yields background", async () => {
  const seen: string[] = [];
  let free = 0;
  const scheduler = new DigestScheduler(policy, {
    freeMemory: () => free,
    sleep: () => Promise.resolve(),
  });
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    step: (job, _budget, signal) => {
      signal.throwIfAborted();
      seen.push(`${job.sessionID}:${job.cursor ?? "start"}`);
      return Promise.resolve(job.cursor ? undefined : "next");
    },
    close: () => {},
  });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "tstv1-a", updated: 1 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "tstv1-b", updated: 2 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "tstv1-a", updated: 1 },
    "attention",
  );
  assertEquals(await scheduler.tick(), false);
  free = 1000;
  scheduler.interactive("request", true);
  assertEquals(await scheduler.tick(), false);
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "tstv1-b", updated: 2 },
    "interactive",
    undefined,
    false,
  );
  assertEquals(await scheduler.tick(), true);
  scheduler.interactive("request", false);
  while (await scheduler.tick()) { /* drain bounded slices */ }
  assertEquals(seen, [
    "tstv1-b:start",
    "tstv1-b:next",
    "tstv1-a:start",
    "tstv1-a:next",
  ]);
  await scheduler.stop();
});
test("no-viewer pause drains the current slice, parks cursors and admits essential work before resume", async () => {
  const scheduler = new DigestScheduler({ ...policy, cpu: 1 }, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const seen: string[] = [];
  scheduler.register({
    identity: "test-v1",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("not requested")),
    close() {},
    async step(job, _budget, _signal, execution) {
      seen.push(job.cursor ?? "chunk");
      if (!job.cursor) {
        entered.resolve();
        await execution.wait(release.promise, "io");
        seen.push("settled");
        return "resume";
      }
    },
  });
  scheduler.setScope("viewer", { sessions: [] });
  scheduler.enqueue(
    { provider: "test-v1", sessionID: "one", updated: 1 },
    "background",
  );
  await scheduler.tick();
  await entered.promise;
  scheduler.release("viewer");
  release.resolve();
  await Promise.resolve();
  while (await scheduler.tick()) { /* join only the admitted slice */ }
  assertEquals(seen, ["chunk"]);
  assertEquals(scheduler.queued, 1);
  assertEquals(scheduler.waitReason, "paused with no viewers");
  const essential = scheduler.execute(() => {
    seen.push("page");
    return Promise.resolve();
  }, new AbortController().signal);
  scheduler.setScope("next", { sessions: [] });
  await scheduler.tick();
  await essential;
  assertEquals(seen.at(-1), "page");
  while (await scheduler.tick()) { /* resume retained cursor */ }
  assertEquals(seen, ["chunk", "page", "chunk", "settled", "resume"]);
  await scheduler.stop();
});

test("compareDigestJobOrder enforces all 6 ordering levels strictly", () => {
  const base: DigestJobOrderKey = {
    optional: true,
    membership: 1,
    priority: 3,
    readyAt: 10,
    updated: 500,
    order: 5,
  };
  // 1. optional: false before true
  assertEquals(
    compareDigestJobOrder({ ...base, optional: false, membership: 1 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, optional: false }),
    false,
  );
  // 2. membership: 0 before 1
  assertEquals(
    compareDigestJobOrder({ ...base, membership: 0, priority: 3 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, membership: 0 }),
    false,
  );
  // 3. priority: smaller rank first
  assertEquals(
    compareDigestJobOrder({ ...base, priority: 1, readyAt: 999 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, priority: 1 }),
    false,
  );
  // 4. readyAt: smaller dispatch epoch first (anti-starvation)
  assertEquals(
    compareDigestJobOrder({ ...base, readyAt: 9, updated: 1 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, readyAt: 9, updated: 1 }),
    false,
  );
  // 5. updated: newer first within same dispatch epoch
  assertEquals(
    compareDigestJobOrder({ ...base, updated: 600, order: 99 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, updated: 600, order: 99 }),
    false,
  );
  // 6. order: earlier insertion order first
  assertEquals(
    compareDigestJobOrder({ ...base, order: 4 }, base),
    true,
  );
  assertEquals(
    compareDigestJobOrder(base, { ...base, order: 4 }),
    false,
  );
  // Reflexivity (strict weak ordering: compare(x, x) === false)
  assertEquals(compareDigestJobOrder(base, base), false);
});

test("equal-tier multi-slice jobs interleave slices round-robin without starving older sessions", async () => {
  const seen: string[] = [];
  const remaining = new Map<string, number>([["newer", 5], ["older", 5]]);
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(job.sessionID);
      const left = (remaining.get(job.sessionID) ?? 1) - 1;
      remaining.set(job.sessionID, left);
      return Promise.resolve(left > 0 ? `c-${left}` : undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "older", updated: 100 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "newer", updated: 200 },
    "background",
  );
  try {
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, [
      "newer",
      "older",
      "newer",
      "older",
      "newer",
      "older",
      "newer",
      "older",
      "newer",
      "older",
    ]);
  } finally {
    await scheduler.stop();
  }
});

test("older session finishes in bounded steps despite continuous hot re-enqueue of a newer session", async () => {
  const seen: string[] = [];
  let olderLeft = 4;
  let hotCount = 0;
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(job.sessionID);
      if (job.sessionID === "older") {
        olderLeft--;
        return Promise.resolve(olderLeft > 0 ? `o-${olderLeft}` : undefined);
      }
      hotCount++;
      return Promise.resolve(undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "older", updated: 100 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "hot", updated: 200 },
    "background",
  );
  try {
    let steps = 0;
    while (olderLeft > 0 && steps < 30) {
      const beforeHot = hotCount;
      if (!await scheduler.tick()) {
        await Promise.resolve();
        continue;
      }
      steps++;
      if (hotCount > beforeHot && olderLeft > 0) {
        scheduler.enqueue(
          {
            provider: "test-provider",
            sessionID: "hot",
            updated: 200 + hotCount,
          },
          "background",
        );
      }
    }
    assertEquals(olderLeft, 0);
    assertEquals(seen.length <= 12, true);
  } finally {
    await scheduler.stop();
  }
});

test("older session finishes in bounded steps despite a stream of brand-new newer sessions", async () => {
  const seen: string[] = [];
  let olderLeft = 3;
  let freshIndex = 0;
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(job.sessionID);
      if (job.sessionID === "older") {
        olderLeft--;
        return Promise.resolve(olderLeft > 0 ? `o-${olderLeft}` : undefined);
      }
      return Promise.resolve(undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "older", updated: 100 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "fresh-0", updated: 200 },
    "background",
  );
  try {
    let guard = 0;
    while (olderLeft > 0 && guard < 40) {
      const prevSeen = seen.length;
      if (!await scheduler.tick()) {
        await Promise.resolve();
        continue;
      }
      guard++;
      if (seen.length > prevSeen && olderLeft > 0) {
        freshIndex++;
        scheduler.enqueue(
          {
            provider: "test-provider",
            sessionID: `fresh-${freshIndex}`,
            updated: 200 + freshIndex,
          },
          "background",
        );
      }
    }
    assertEquals(olderLeft, 0);
    assertEquals(seen.length <= 12, true);
  } finally {
    await scheduler.stop();
  }
});

test("selected session outranks directory-visible and non-selected attention, and demotes on scope switch", async () => {
  const seen: string[] = [];
  const remaining = new Map<string, number>([
    ["selected-old", 3],
    ["dir-newer", 2],
    ["attn-newer", 1],
    ["bg-newer", 1],
  ]);
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(job.sessionID);
      const left = (remaining.get(job.sessionID) ?? 1) - 1;
      remaining.set(job.sessionID, left);
      return Promise.resolve(left > 0 ? `c-${left}` : undefined);
    },
  });
  scheduler.enqueue(
    {
      provider: "test-provider",
      sessionID: "selected-old",
      directory: "/proj",
      updated: 10,
    },
    "background",
  );
  scheduler.enqueue(
    {
      provider: "test-provider",
      sessionID: "dir-newer",
      directory: "/proj",
      updated: 500,
    },
    "background",
  );
  scheduler.enqueue(
    {
      provider: "test-provider",
      sessionID: "attn-newer",
      directory: "/other",
      updated: 900,
    },
    "attention",
  );
  scheduler.enqueue(
    {
      provider: "test-provider",
      sessionID: "bg-newer",
      directory: "/other",
      updated: 950,
    },
    "background",
  );
  scheduler.setScope("viewer", {
    directory: "/proj",
    sessions: ["selected-old"],
  });
  try {
    // First two slices go to selected-old even though attn-newer and dir-newer are newer.
    while (seen.length < 2) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, ["selected-old", "selected-old"]);
    // Switch selected session to dir-newer: selected-old demotes immediately, dir-newer runs next.
    scheduler.setScope("viewer", {
      directory: "/proj",
      sessions: ["dir-newer"],
    });
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, [
      "selected-old",
      "selected-old",
      "dir-newer",
      "dir-newer",
      "attn-newer",
      "selected-old",
      "bg-newer",
    ]);
  } finally {
    await scheduler.stop();
  }
});

test("failing job backoff does not block healthy peers and rotates behind them; interactive with high backfill is never demoted", async () => {
  const seen: string[] = [];
  const backoffSleep = Promise.withResolvers<void>();
  let failOnce = true;
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0, retryms: 50 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: (_ms, signal) => {
        signal.addEventListener("abort", () => backoffSleep.resolve(), {
          once: true,
        });
        return backoffSleep.promise;
      },
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push(job.sessionID);
      if (job.sessionID === "flaky" && failOnce) {
        failOnce = false;
        return Promise.reject(new Error("transient failure"));
      }
      return Promise.resolve(undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "flaky", updated: 500 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "peer-a", updated: 100 },
    "background",
  );
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "peer-b", updated: 90 },
    "background",
  );
  try {
    // 1. flaky runs first and fails, entering backoff.
    await scheduler.tick();
    await Promise.resolve();
    let caught = false;
    try {
      await scheduler.tick();
    } catch {
      caught = true;
    }
    assertEquals(caught, true);
    // 2. While flaky is in backoff, peer-a runs unblocked.
    while (seen.length < 2) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, ["flaky", "peer-a"]);
    // 3. Release flaky backoff: flaky's readyAt rotated behind peer-b, so peer-b runs before flaky retry.
    backoffSleep.resolve();
    await Promise.resolve();
    await Promise.resolve();
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, ["flaky", "peer-a", "peer-b", "flaky"]);

    // 4. interactive + backfill: "high" must outrank attention + backfill: "high".
    const order: string[] = [];
    scheduler.register({
      identity: "prio-provider",
      catalog: () => Promise.resolve({ entries: [], authoritative: true }),
      detail: () => Promise.reject(new Error("unused")),
      close() {},
      step(job) {
        order.push(job.sessionID);
        return Promise.resolve(undefined);
      },
    });
    scheduler.enqueue(
      {
        provider: "prio-provider",
        sessionID: "attn-high",
        updated: 999,
        backfill: "high",
      },
      "attention",
    );
    scheduler.enqueue(
      {
        provider: "prio-provider",
        sessionID: "interactive-high",
        updated: 1,
        backfill: "high",
      },
      "interactive",
    );
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(order, ["interactive-high", "attn-high"]);
  } finally {
    backoffSleep.resolve();
    await scheduler.stop();
  }
});

test("promote updates directory and max updated without clobbering targeted messages or active changed state", async () => {
  const seen: {
    sessionID: string;
    directory?: string;
    updated: number;
    messages?: string[];
  }[] = [];
  const scheduler = new DigestScheduler(
    { ...policy, cpu: 1, parallel: 1, idlems: 0, maxpending: 16 },
    {
      now: () => 100,
      freeMemory: () => 1000,
      sleep: () => Promise.resolve(),
    },
  );
  scheduler.register({
    identity: "test-provider",
    catalog: () => Promise.resolve({ entries: [], authoritative: true }),
    detail: () => Promise.reject(new Error("unused")),
    close() {},
    step(job) {
      seen.push({
        sessionID: job.sessionID,
        directory: job.directory,
        updated: job.updated,
        messages: job.messages,
      });
      return Promise.resolve(undefined);
    },
  });
  scheduler.enqueue(
    { provider: "test-provider", sessionID: "s1", updated: 50 },
    "background",
    {
      sessionID: "s1",
      reason: "messages",
      revision: 1,
      messages: ["m1"],
    },
  );
  assertEquals(
    scheduler.promote(
      {
        provider: "test-provider",
        sessionID: "s1",
        directory: "/repo",
        updated: 120,
      },
      "background",
    ),
    true,
  );
  assertEquals(
    scheduler.promote(
      { provider: "test-provider", sessionID: "s1", updated: 10 },
      "background",
    ),
    true,
  );
  try {
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await Promise.resolve();
    }
    assertEquals(seen, [{
      sessionID: "s1",
      directory: "/repo",
      updated: 120,
      messages: ["m1"],
    }]);
  } finally {
    await scheduler.stop();
  }
});
