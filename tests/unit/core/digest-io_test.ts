// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  DigestReadGate,
  digestReadLane,
} from "../../../core/digest/read-gate.ts";
import { digestRequestPriority } from "../../../core/digest/requests.ts";
import { test } from "../../support/resources.ts";

test("native permission cannot silently default to the foreground lane", async () => {
  const gate = new DigestReadGate();
  const signal = new AbortController().signal;
  const omitted = Reflect.apply(gate.acquire, gate, [signal, true]);
  const admission = await Promise.allSettled([omitted]);
  if (admission[0].status === "fulfilled") admission[0].value();
  assertEquals(admission[0].status, "rejected");
});

test("a held background request and its queue cannot delay or be preempted by a foreground read", async () => {
  let preemptions = 0;
  const gate = new DigestReadGate(() => preemptions++);
  const signal = new AbortController().signal;
  const first = await gate.acquire(signal, false, undefined, "background");
  let backlogStarted = false;
  const backlog = gate.acquire(signal, false, undefined, "background").then(
    (release) => {
      backlogStarted = true;
      release();
    },
  );
  try {
    const foreground = gate.acquire(signal, true, undefined, "interactive");
    const observed = await Promise.race([foreground, Promise.resolve(null)]);
    assertEquals(typeof observed, "function");
    (await foreground)();
    assertEquals(backlogStarted, false);
    assertEquals(preemptions, 0);
  } finally {
    first();
    await backlog;
  }
  assertEquals(backlogStarted, true);
});

test("D113: hydrate cannot delay foreground interactive or bulk admission", async () => {
  const gate = new DigestReadGate();
  const controller = new AbortController();
  const { signal } = controller;
  const priority = digestRequestPriority({ t: "hydrate" });
  const interactive = priority === "interactive";
  const releaseBackground = await gate.acquire(
    signal,
    false,
    undefined,
    "background",
  );
  const hydrate = gate.acquire(
    signal,
    interactive,
    undefined,
    digestReadLane("background", interactive),
  );
  const read = gate.acquire(signal, true, undefined, "interactive");
  const bulk = gate.acquire(signal, true, undefined, "bulk");
  try {
    const pending = Promise.resolve(null);
    const [readPermit, bulkPermit] = await Promise.all([
      Promise.race([read, pending]),
      Promise.race([bulk, pending]),
    ]);
    assertEquals(
      { interactive: Boolean(readPermit), bulk: Boolean(bulkPermit) },
      { interactive: true, bulk: true },
      "Foreground admission must not wait for hydration",
    );
    assertEquals(await Promise.race([hydrate, pending]), null);
    assertEquals(priority, "attention");
  } finally {
    controller.abort();
    releaseBackground();
    for (const permit of await Promise.allSettled([hydrate, read, bulk])) {
      if (permit.status === "fulfilled") permit.value();
    }
  }
});

test("D113: retained list serves the foreground without native inventory", () => {
  assertEquals(digestRequestPriority({ t: "retained.list" }), "interactive");
});

test("digest request priority preserves provider read intent", () => {
  for (
    const priority of ["user", "attention", "visible", "background"] as const
  ) {
    assertEquals(
      digestRequestPriority({ t: "read", priority }),
      priority === "user" ? "interactive" : priority,
    );
  }
});

test("digest reads borrow foreground admission only on a promoted interactive turn", () => {
  for (
    const lane of ["bulk", "control", "interactive", "background"] as const
  ) {
    assertEquals(digestReadLane(lane, false), "background");
    assertEquals(
      digestReadLane(lane, true),
      lane === "background" ? "interactive" : lane,
    );
  }
  assertEquals(digestReadLane("isolated", false), "isolated");
  assertEquals(digestReadLane("isolated", true), "isolated");
});

test("the queued demanded key can cross lanes without running other background reads", async () => {
  const gate = new DigestReadGate();
  const signal = new AbortController().signal;
  const hold = await gate.acquire(signal, false, undefined, "background");
  const demand = new AbortController();
  const queued = gate.acquire(
    signal,
    false,
    undefined,
    "background",
    demand.signal,
    "interactive",
  );
  try {
    assertEquals(await Promise.race([queued, Promise.resolve(null)]), null);
    demand.abort();
    const moved = await Promise.race([queued, Promise.resolve(null)]);
    assertEquals(typeof moved, "function");
    (await queued)();
  } finally {
    hold();
  }
});

test("only an essential native permission blocked by background I/O requests preemption", async () => {
  let preemptions = 0;
  const gate = new DigestReadGate(() => {
    preemptions++;
  });
  const signal = new AbortController().signal;
  const background = await gate.acquire(
    signal,
    false,
    undefined,
    "interactive",
  );
  const essential = gate.acquire(signal, true, undefined, "interactive");
  assertEquals(preemptions, 1);
  background();
  const release = await essential;
  const peer = gate.acquire(signal, true, undefined, "interactive");
  assertEquals(
    preemptions,
    1,
    "An essential peer cannot retire an essential I/O owner",
  );
  release();
  (await peer)();
});

test("native I/O permission is bounded independently of the executing turn and prioritizes essential reads", async () => {
  const gate = new DigestReadGate(), entered: string[] = [];
  const signal = new AbortController().signal;
  const first = await gate.acquire(signal, false, undefined, "interactive");
  entered.push("held");
  const background = gate.acquire(signal, false, undefined, "interactive").then(
    (release) => {
      entered.push("background");
      release();
      return "last";
    },
  );
  const essential = gate.acquire(signal, true, undefined, "interactive").then(
    (release) => {
      entered.push("essential");
      release();
      return "next";
    },
  );
  assertEquals(entered, ["held"]);
  first();
  assertEquals(await essential, "next");
  assertEquals(await background, "last");
  assertEquals(entered, ["held", "essential", "background"]);
});

test("cancelled queued I/O never starts and active permission is joined before reuse", async () => {
  const gate = new DigestReadGate();
  const active = new AbortController(), queued = new AbortController();
  let next = false, cancelled = false;
  const first = await gate.acquire(
    active.signal,
    false,
    undefined,
    "interactive",
  );
  const retired = gate.acquire(queued.signal, false, undefined, "interactive")
    .then((release) => {
      cancelled = true;
      release();
    });
  const retiredOutcome = Promise.allSettled([retired]);
  queued.abort();
  active.abort();
  const replacement = gate.acquire(
    new AbortController().signal,
    true,
    undefined,
    "interactive",
  ).then(
    (release) => {
      next = true;
      release();
    },
  );
  await Promise.resolve();
  assertEquals(next, false);
  first();
  await replacement;
  assertEquals((await retiredOutcome)[0].status, "rejected");
  assertEquals(cancelled, false);
});
