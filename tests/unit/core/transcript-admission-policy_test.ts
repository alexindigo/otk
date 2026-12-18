// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { TranscriptAdmission } from "../../../core/requests/transcript-admission.ts";
import { bounded } from "../../support/resources.ts";

type Lane = "now" | "soon" | "later";

// Deliberately synthetic lanes and labels: this fixture does not model T'.
function fixture(lanes = new Map<string, Lane>()) {
  return new TranscriptAdmission<Lane>({
    classify: ({ variant }) => lanes.get(variant) ?? "later",
    current: "now",
    slots: [
      { lane: "now", capacity: 1 },
      { lane: "soon", capacity: 1, reserved: true },
      { lane: "later", capacity: 1 },
    ],
  });
}

// Observe the scheduled admission turn, not an elapsed-time threshold.
function turn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

Deno.test("shared bodies admit and deliver per consumer; other cursors serialize", async () => {
  const queue = fixture();
  const owner = new AbortController();
  const detached = new AbortController();
  const hold = Promise.withResolvers<string>();
  const receipts: string[] = [];
  const reports: string[] = [];
  const runs: string[] = [];
  let nativeSignal: AbortSignal | undefined;
  let reportAfterDetach = () => {};
  const read = (label: string, variant: string, signal = owner.signal) =>
    queue.read(
      { connection: "socket", sessionID: "session", variant, signal },
      () => receipts.push(label),
      (signal, _lane, delivery) => {
        runs.push(label);
        if (variant !== "newest") return Promise.resolve(variant);
        nativeSignal = signal;
        reportAfterDetach = () =>
          delivery.progress({ phase: "waiting", code: "working" });
        delivery.progress({ phase: "running", code: "working" });
        return hold.promise;
      },
      {
        progress: ({ phase }) => reports.push(`${label}:${phase}`),
        publish: () => {},
      },
    );
  const one = read(
    "one",
    "newest",
    AbortSignal.any([owner.signal, detached.signal]),
  );
  const two = read("two", "newest");
  const older = read("older", "before:10");
  const settled = Promise.allSettled([one, two, older]);
  try {
    await turn();
    assertEquals(receipts, ["one", "two"]);
    assertEquals(runs, ["one"]);
    detached.abort();
    await bounded(
      "detached receipt",
      assertRejects(() => one, DOMException, "aborted"),
    );
    assertEquals(nativeSignal?.aborted, false);
    reportAfterDetach();
    assertEquals(reports, ["one:running", "two:running", "two:waiting"]);
    hold.resolve("shared result");
    assertEquals(
      await bounded("surviving receipts", Promise.all([two, older])),
      [
        "shared result",
        "before:10",
      ],
    );
    assertEquals(receipts, ["one", "two", "older"]);
    assertEquals(runs, ["one", "older"]);
  } finally {
    owner.abort();
    hold.resolve("");
    await settled;
    await queue.idle();
  }
});

Deno.test("metadata keys share only per socket; only adjacent lease updates share", async () => {
  const queue = fixture();
  const owner = new AbortController();
  const executions: string[] = [];
  const admitted: string[] = [];
  const submit = (
    label: string,
    variant: string,
    ordered = false,
    connection = "socket",
  ) =>
    queue.background(
      {
        connection,
        method: ordered ? "lease" : "metadata",
        variant,
        ordered,
        signal: owner.signal,
      },
      () => admitted.push(label),
      () => {
        executions.push(label);
        return Promise.resolve(label);
      },
    );
  const reads = [
    submit("list", "one"),
    submit("duplicate list", "one"),
    submit("next list", "two"),
    submit("other socket", "one", false, "other"),
    submit("A", "a", true),
    submit("duplicate A", "a", true),
    submit("B", "b", true),
    submit("A again", "a", true),
  ];
  const settled = Promise.allSettled(reads);
  try {
    const results = await bounded(
      "metadata and lease reads",
      Promise.all(reads),
    );
    assertEquals(executions, [
      "list",
      "next list",
      "other socket",
      "A",
      "B",
      "A again",
    ]);
    assertEquals(results, [
      "list",
      "list",
      "next list",
      "other socket",
      "A",
      "A",
      "B",
      "A again",
    ]);
    assertEquals(admitted.length, reads.length);
  } finally {
    owner.abort();
    await settled;
    await queue.idle();
  }
});

Deno.test("held lanes stay independent; reclassification wakes without a permit release", async () => {
  const lanes = new Map<string, Lane>([
    ["current", "now"],
    ["next current", "now"],
    ["next attention", "soon"],
  ]);
  const queue = fixture(lanes);
  const owner = new AbortController();
  const holds = new Map<string, PromiseWithResolvers<void>>();
  const admitted: string[] = [];
  const reads: Promise<unknown>[] = [];
  const submit = (variant: string, metadata = false) => {
    const hold = Promise.withResolvers<void>();
    const demand = { connection: "socket", variant, signal: owner.signal };
    holds.set(variant, hold);
    const admit = () => admitted.push(variant);
    const run = async (_signal: AbortSignal, lane: Lane) => {
      await hold.promise;
      return lane;
    };
    const result = metadata
      ? queue.background({ ...demand, method: "metadata" }, admit, run)
      : queue.read({ ...demand, sessionID: variant }, admit, run);
    reads.push(result);
    return result;
  };
  try {
    const background = submit("background");
    await turn();
    submit("next background", true);
    const current = submit("current");
    submit("next current");
    const promoted = submit("promoted");
    assertEquals(admitted, ["background", "current"]);
    await turn();
    assertEquals(admitted, ["background", "current"]);

    lanes.set("promoted", "soon");
    queue.factsChanged();
    await turn();
    assertEquals(admitted, ["background", "current", "promoted"]);
    submit("next attention");

    holds.get("background")!.resolve();
    assertEquals(await background, "later");
    await turn();
    assertEquals(admitted, ["background", "current", "promoted"]);

    holds.get("current")!.resolve();
    assertEquals(await current, "now");
    await turn();
    assertEquals(admitted, [
      "background",
      "current",
      "promoted",
      "next current",
    ]);

    holds.get("promoted")!.resolve();
    assertEquals(await promoted, "soon");
    await turn();
    assertEquals(admitted, [
      "background",
      "current",
      "promoted",
      "next current",
      "next attention",
      "next background",
    ]);
  } finally {
    const settled = Promise.allSettled(reads);
    owner.abort();
    for (const hold of holds.values()) hold.resolve();
    await settled;
    await queue.idle();
  }
});

Deno.test("socket close retires queued reads and wakes other work without releasing a held permit", async () => {
  const queue = fixture(
    new Map<string, Lane>([
      ["held", "now"],
      ["queued", "now"],
    ]),
  );
  const socket = new AbortController();
  const other = new AbortController();
  const cleanup = Promise.withResolvers<void>();
  const edges: string[] = [];
  let nativeSignal: AbortSignal | undefined;
  const submit = (connection: string, sessionID: string, signal: AbortSignal) =>
    queue.read(
      { connection, sessionID, variant: sessionID, signal },
      () => edges.push(sessionID),
      async (signal) => {
        if (sessionID !== "held") return sessionID;
        nativeSignal = signal;
        await cleanup.promise;
        edges.push("cleaned up");
        signal.throwIfAborted();
      },
    );
  const held = submit("closing", "held", socket.signal);
  const queued = submit("closing", "queued", socket.signal);
  const surviving = submit("other", "surviving", other.signal);
  const settled = Promise.allSettled([held, queued, surviving]);
  try {
    await turn();
    assertEquals(edges, ["held"]);
    socket.abort();
    await bounded(
      "closed socket receipts",
      Promise.all([
        assertRejects(() => held, DOMException, "aborted"),
        assertRejects(() => queued, DOMException, "aborted"),
      ]),
    );
    assertEquals(nativeSignal?.aborted, true);
    await turn();
    assertEquals(edges, ["held", "surviving"]);
    assertEquals(await surviving, "surviving");
    cleanup.resolve();
    await queue.idle();
    assertEquals(edges, ["held", "surviving", "cleaned up"]);
  } finally {
    socket.abort();
    other.abort();
    cleanup.resolve();
    await settled;
    await queue.idle();
  }
});
