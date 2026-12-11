// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { FETCH_SLOTS, fetchTier } from "@otk/protocol";
import { isTranscriptRead } from "../../../core/requests/admission.ts";
import { TranscriptAdmission } from "../../../core/requests/transcript-admission.ts";
import { bounded } from "../../support/resources.ts";

type Lane = keyof typeof FETCH_SLOTS | "legacy";

/** Use T' priority and slots over a deterministic feed of server facts. */
function fixture(attention = (_id: string, _watermark?: number) => false) {
  return new TranscriptAdmission<Lane>({
    classify(demand) {
      if (!("sessionID" in demand)) return "background";
      const view = demand.view?.();
      const session = { id: demand.sessionID, instanceID: "fixture" };
      return fetchTier({
        kind: "content",
        session,
        attention: attention(session.id, view?.attentionWatermark),
      }, {
        currentSession: view?.selected === session.id ? session : undefined,
      })?.reservation ?? "legacy";
    },
    current: "current",
    slots: [
      { lane: "current", capacity: FETCH_SLOTS.current },
      { lane: "attention", capacity: FETCH_SLOTS.attention, reserved: true },
      { lane: "background", capacity: FETCH_SLOTS.background },
      { lane: "legacy", capacity: 1 },
    ],
  });
}

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

Deno.test("a queued read wakes when native facts grant attention without a permit release", async () => {
  let pending = false;
  const scheduler = fixture((id) => pending && id === "ask");
  const release = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  const read = (
    sessionID: string,
    run: (lane: Lane) => Promise<unknown>,
  ) =>
    scheduler.read(
      { connection: "legacy", sessionID, variant: "newest", signal },
      () => {},
      (_, tier) => run(tier),
    );
  const entered = Promise.withResolvers<void>();
  const held = read("held", (lane) => {
    assertEquals(lane, "legacy");
    entered.resolve();
    return release.promise;
  });
  try {
    await bounded("explicit legacy permit held", entered.promise);
    const ask = read("ask", (tier) => Promise.resolve(tier));
    // Let the queued read be classified with the working facts first.
    await turn();
    pending = true;
    scheduler.factsChanged();
    assertEquals(
      await bounded("attention while the legacy permit stays held", ask),
      "attention",
    );
  } finally {
    release.resolve();
    await held;
  }
});

Deno.test("recent and scroll pages and historical bodies have one admission policy", () => {
  for (
    const { method, variant } of [
      { method: "session.messages", variant: "recent" },
      { method: "session.messages", variant: "scroll (before cursor)" },
      { method: "history.messages", variant: "historical body" },
    ]
  ) assertEquals(isTranscriptRead(method), true, `${method}: ${variant}`);
  assertEquals(isTranscriptRead("session.transcriptDelta"), false);
  assertEquals(isTranscriptRead("storage.reconcile"), false);
});

Deno.test("a selected read can lose its last consumer after acceptance but before execution", async () => {
  const scheduler = fixture();
  const socket = new AbortController();
  const edges: string[] = [];
  const result = scheduler.read(
    {
      connection: "selected",
      sessionID: "session",
      variant: "newest",
      view: () => ({ selected: "session" }),
      signal: socket.signal,
    },
    () => edges.push("accepted"),
    () => {
      edges.push("running");
      return Promise.resolve();
    },
  );
  const rejected = assertRejects(() => result, DOMException, "aborted");
  const beforeAbort = [...edges];
  socket.abort();
  await rejected;
  await scheduler.idle();
  assertEquals(beforeAbort, ["accepted"]);
  assertEquals(edges, ["accepted"]);
});

Deno.test("an admission callback that aborts then throws logs settlement once", async () => {
  const scheduler = fixture();
  const socket = new AbortController();
  const schedule: [string, Lane][] = [];
  const result = scheduler.read(
    {
      connection: "selected",
      sessionID: "session",
      variant: "newest",
      view: () => ({ selected: "session" }),
      signal: socket.signal,
    },
    () => {
      socket.abort();
      throw new Error("delivery failed after cancellation");
    },
    () => Promise.resolve(),
    {
      progress() {},
      publish() {},
      schedule(event, lane) {
        schedule.push([event, lane]);
      },
    },
  );
  await assertRejects(() => result, DOMException, "aborted");
  await scheduler.idle();
  assertEquals(schedule, [
    ["queued", "current"],
    ["granted", "current"],
    ["settled", "current"],
  ]);
});

Deno.test("closing a socket aborts its active read and retires its queued reads", async () => {
  const scheduler = fixture();
  const socket = new AbortController();
  const entered = Promise.withResolvers<void>();
  let queuedAdmissions = 0;
  let activeSignal: AbortSignal | undefined;
  const held = scheduler.read(
    {
      connection: "closing",
      sessionID: "active",
      variant: "newest",
      signal: socket.signal,
    },
    () => {},
    (signal) => {
      activeSignal = signal;
      entered.resolve();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  );
  const queued = scheduler.read(
    {
      connection: "closing",
      sessionID: "queued",
      variant: "newest",
      signal: socket.signal,
    },
    () => queuedAdmissions++,
    () => Promise.resolve(),
  );
  const retired = Promise.all([
    assertRejects(() => held, DOMException, "aborted"),
    assertRejects(() => queued, DOMException, "aborted"),
  ]);
  await entered.promise;
  socket.abort();
  await retired;
  assertEquals(activeSignal?.aborted, true);
  assertEquals(queuedAdmissions, 0);
  assertEquals(
    await scheduler.read(
      {
        connection: "open",
        sessionID: "queued",
        variant: "newest",
        signal: new AbortController().signal,
      },
      () => {},
      () => Promise.resolve("not lost"),
    ),
    "not lost",
  );
});

Deno.test("only owned attention facts reserve the attention slot; legacy reads still settle", async () => {
  // The request-contract gate supplies real native/Inbox facts to the
  // production classifier. Here the fixture makes that input deterministic.
  const scheduler = fixture((id, watermark) =>
    id === "ask" || id === "finished" && watermark !== undefined &&
      200 > Math.max(watermark, 198)
  );
  const admitted: [string, Lane][] = [];
  const signal = new AbortController().signal;
  const request = (
    connection: string,
    sessionID: string,
    attentionWatermark?: number,
  ) =>
    scheduler.read(
      {
        connection,
        sessionID,
        variant: "newest",
        view: () => ({ attentionWatermark }),
        signal,
      },
      () => {},
      (_signal, tier) => {
        admitted.push([connection, tier]);
        return Promise.resolve();
      },
    );
  await Promise.all([
    request("legacy-finish", "finished"),
    request("already-saw-finish", "finished", 200),
    request("new-finish", "finished", 199),
    request("legacy-ask", "ask"),
  ]);
  assertEquals(admitted, [
    ["new-finish", "attention"],
    ["legacy-ask", "attention"],
    ["legacy-finish", "legacy"],
    ["already-saw-finish", "legacy"],
  ]);
});

Deno.test("current and attention slots stay independent of queued scope pages and explicit bodies", async () => {
  const scheduler = fixture((id) => id.startsWith("ask"));
  const started: [string, Lane][] = [];
  const admitted: string[] = [], settled: string[] = [];
  const active = { current: 0, attention: 0, background: 0, legacy: 0 };
  const peak = { ...active };
  const owner = new AbortController();
  const holding = new Map<string, PromiseWithResolvers<void>>();
  const start = (
    id: string,
    kind: "selected" | "scope" | "body" = "body",
  ) => {
    const hold = Promise.withResolvers<void>();
    holding.set(id, hold);
    const demand = { connection: id, variant: id, signal: owner.signal };
    const admit = () => admitted.push(id);
    const run = async (_signal: AbortSignal, lane: Lane) => {
      started.push([id, lane]);
      peak[lane] = Math.max(peak[lane], ++active[lane]);
      await hold.promise;
      active[lane]--;
      return id;
    };
    const result = kind === "scope"
      ? scheduler.background({ ...demand, method: "fixture-scope" }, admit, run)
      : scheduler.read(
        {
          ...demand,
          sessionID: id,
          view: () => ({ selected: kind === "selected" ? id : undefined }),
        },
        admit,
        run,
      );
    return result.then((value) => {
      settled.push(id);
      return value;
    });
  };
  const results = [
    start("scope-one", "scope"),
    start("scope-two", "scope"),
    start("old-body"),
    start("current-one", "selected"),
    start("current-two", "selected"),
    start("ask-one"),
    start("ask-two"),
  ];
  const drained = Promise.allSettled(results);
  try {
    assertEquals(admitted, ["current-one"]);
    await turn();
    assertEquals(admitted, ["current-one", "ask-one"]);
    holding.get("current-one")!.resolve();
    assertEquals(await results[3], "current-one");
    await turn();
    assertEquals(admitted, ["current-one", "ask-one", "current-two"]);
    holding.get("ask-one")!.resolve();
    assertEquals(await results[5], "ask-one");
    await turn();
    assertEquals(started, [
      ["current-one", "current"],
      ["ask-one", "attention"],
      ["current-two", "current"],
      ["ask-two", "attention"],
      ["scope-one", "background"],
      ["old-body", "legacy"],
    ]);
    assertEquals(active, { ...FETCH_SLOTS, legacy: 1 });
    for (
      const [id, index] of [
        ["scope-one", 0],
        ["scope-two", 1],
        ["old-body", 2],
        ["current-two", 4],
        ["ask-two", 6],
      ] as const
    ) {
      holding.get(id)!.resolve();
      assertEquals(await bounded(id, results[index]), id);
    }
    assertEquals(admitted, started.map(([id]) => id));
    assertEquals(admitted.at(-1), "scope-two");
    assertEquals(settled, [
      "current-one",
      "ask-one",
      "scope-one",
      "scope-two",
      "old-body",
      "current-two",
      "ask-two",
    ]);
    assertEquals(peak, { ...FETCH_SLOTS, legacy: 1 });
    assertEquals(active, {
      current: 0,
      attention: 0,
      background: 0,
      legacy: 0,
    });
  } finally {
    owner.abort();
    for (const hold of holding.values()) hold.resolve();
    await drained;
    await scheduler.idle();
  }
});

Deno.test("duplicates share one native result; distinct cursors serialize and owner close cancels", async () => {
  const scheduler = fixture();
  const first = new AbortController();
  const second = new AbortController();
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<string>();
  let calls = 0;
  const demand = {
    connection: "old",
    sessionID: "session",
    variant: "page",
  };
  const read = (signal: AbortSignal, variant = "page") =>
    scheduler.read(
      { ...demand, variant, signal },
      () => {},
      () => {
        calls++;
        started.resolve();
        return hold.promise;
      },
    );
  const one = read(first.signal);
  const two = read(second.signal);
  const next = read(second.signal, "before");
  const after = assertRejects(() => one, DOMException, "aborted");
  await started.promise;
  first.abort();
  await after;
  assertEquals(calls, 1);
  hold.resolve("same page");
  assertEquals(await two, "same page");
  assertEquals(await next, "same page");
  assertEquals(calls, 2);
});

Deno.test("2,600 explicit legacy body demands settle without borrowing a reserved slot", async () => {
  const scheduler = fixture();
  const controller = new AbortController();
  let peak = 0, active = 0, calls = 0;
  const admitted: number[] = [];
  const reads = Array.from({ length: 2600 }, (_, id) =>
    scheduler.read({
      connection: "old",
      sessionID: String(id),
      variant: "newest",
      signal: controller.signal,
    }, () =>
      admitted.push(id), async (_signal, lane) => {
      assertEquals(lane, "legacy");
      calls++;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return id;
    }));
  assertEquals(
    await Promise.all(reads),
    Array.from({ length: 2600 }, (_, id) => id),
  );
  assertEquals(admitted, Array.from({ length: 2600 }, (_, id) => id));
  assertEquals(calls, 2600);
  assertEquals(peak, 1);
});
