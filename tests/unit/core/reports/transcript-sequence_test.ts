// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID, TranscriptSequenceReport } from "@otk/contract";
import { IndexStore } from "../../../../core/index/store.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import {
  coalesceDirtyKeys,
  DigestBridge,
} from "../../../../core/digest/bridge.ts";
import type { DirtySession } from "@otk/harness";
import { cfg } from "../../../support/config.ts";

const session = "tstv1-sequence" as SessionID;

Deno.test("transcript sequence reports reach only the digest owner of an open stream", function reportSequence() {
  const index = new IndexStore();
  const observed: TranscriptSequenceReport[] = [];
  const bridge = createReportBridge({
    sink: {
      index,
      indexUpsert: index.upsertMetadata.bind(index),
      indexReset: index.resetMetadata.bind(index),
      indexRemove: index.remove.bind(index),
      connection() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {},
    },
    publication: new TranscriptPublication({ replayops: 4, replaybytes: 100 }),
    now: Date.now,
    startGeneration: () => 1,
    diagnostic() {},
    observeSequence: (report) => observed.push(report),
  });
  const { stream } = bridge.open({});
  bridge.transcriptSequence!({ stream, session, from: 3, through: 4 });
  bridge.transcriptSequence!({
    stream: "retired" as typeof stream,
    session,
    from: 5,
    through: 5,
  });
  assertEquals(observed, [{ stream, session, from: 3, through: 4 }]);
});

Deno.test("the digest bridge turns a sequence report into coverage without keys", function digestSequence() {
  const options = {
    statePath: "/unused",
    provider: "test",
    policy: cfg().digest,
    publish() {},
  };
  const observed: unknown[] = [];
  const owner = new DigestBridge({ ...options, managedReader: true });
  owner.observe = (connection, dirty) => observed.push([connection, dirty]);
  owner.observeSequence({ stream: "test", session, from: 7, through: 7 });
  assertEquals(observed, [[0, [{
    sessionID: session,
    revision: 0,
    reason: "messages",
    messages: [],
    sequence: { from: 7, through: 7 },
  }]]]);
  const unmanaged = new DigestBridge(options);
  unmanaged.observe = (connection, dirty) => observed.push([connection, dirty]);
  unmanaged.observeSequence({ stream: "test", session, from: 8, through: 8 });
  assertEquals(observed.length, 1);
});

Deno.test("queued dirty keys coalesce coverage and drop it with a full observation", function coalesceSequence() {
  const messages = (keys: string[], from?: number) => ({
    sessionID: session,
    revision: 1,
    reason: "messages" as const,
    messages: keys,
    ...(from === undefined ? {} : { sequence: { from, through: from } }),
  });
  const reasons = new Set(["messages" as const]);
  let keys = coalesceDirtyKeys(undefined, messages(["a"]), 2);
  assertEquals(keys, { messages: ["a"] });
  keys = coalesceDirtyKeys({ ...keys, reasons }, messages([], 3), 2);
  keys = coalesceDirtyKeys({ ...keys, reasons }, messages([], 4), 2);
  assertEquals(keys, { messages: ["a"], sequence: { from: 3, through: 4 } });
  assertEquals(
    coalesceDirtyKeys(
      { ...keys, reasons },
      { sessionID: session, revision: 2, reason: "attention" },
      2,
    ),
    keys,
    "attention keeps the queued keys",
  );
  assertEquals(
    coalesceDirtyKeys(
      { ...keys, reasons },
      { sessionID: session, revision: 2, reason: "messages" },
      2,
    ),
    {},
  );
  assertEquals(
    coalesceDirtyKeys(
      { messages: ["x"], reasons: new Set(["attention" as const]) },
      messages([], 9),
      2,
    ),
    { messages: [], sequence: { from: 9, through: 9 } },
    "attention-only history does not merge into new keys",
  );
});

Deno.test("queued coverage reaches the worker with its keys and is dropped with them on a lost batch", async function postSequence() {
  const OriginalWorker = globalThis.Worker;
  const batches: { sessions: DirtySession[]; reject(): void }[] = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postMessage(data: Record<string, unknown>) {
      const reply = (t: string, more = {}) =>
        queueMicrotask(() =>
          this.onmessage?.(
            {
              data: { t, run: data.run, id: data.id, ...more },
            } as MessageEvent,
          )
        );
      if (data.t === "start") reply("accepted");
      if (data.t === "stop") reply("stopped");
      if (data.t === "dirty") {
        batches.push({
          sessions: data.sessions as DirtySession[],
          reject: () => reply("error", { message: "lost batch" }),
        });
      }
    }
    terminate() {}
  }
  const statePath = await Deno.makeTempDir({ prefix: "sequence-post-" });
  (globalThis as unknown as { Worker: typeof Worker }).Worker =
    FakeWorker as unknown as typeof Worker;
  const bridge = new DigestBridge({
    statePath,
    provider: "test",
    policy: cfg().digest,
    managedReader: true,
    publish() {},
    diagnostic() {},
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    await bridge.start();
    bridge.observe(0, [{
      sessionID: session,
      revision: 1,
      reason: "messages",
      messages: ["a"],
    }]);
    bridge.observeSequence({ stream: "test", session, from: 3, through: 3 });
    await settle();
    assertEquals(batches.length, 1);
    assertEquals(
      batches[0].sessions.map(({ messages, sequence }) => ({
        messages,
        sequence,
      })),
      [{ messages: ["a"], sequence: { from: 3, through: 3 } }],
    );
    batches[0].reject();
    await settle();
    assertEquals(batches.length, 2);
    assertEquals(batches[1].sessions[0].messages, undefined);
    assertEquals(batches[1].sessions[0].sequence, undefined);
  } finally {
    await bridge.stop();
    (globalThis as unknown as { Worker: typeof Worker }).Worker =
      OriginalWorker;
    await Deno.remove(statePath, { recursive: true });
  }
});
