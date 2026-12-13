// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID, SessionsLiveOutcomesResult } from "@otk/contract";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

Deno.test("bootstrap reads only retained terminal IDs and discards results after close", async function testRetainedOutcomes() {
  const index = new IndexStore();
  const retained = "tstv1-retained" as SessionID;
  const other = "tstv1-other" as SessionID;
  const calls: { ids: readonly SessionID[]; signal: AbortSignal }[] = [];
  const verdict = Promise.withResolvers<SessionsLiveOutcomesResult>();
  const late = Promise.withResolvers<SessionsLiveOutcomesResult>();
  const bridge = createReportBridge({
    sink: {
      index,
      retainedSessions: [other, retained],
      retainedTerminalSessions: (candidates) =>
        candidates.filter((id) => id === retained),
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
    readOutcomes({ ids }, { signal }) {
      calls.push({ ids, signal });
      return calls.length === 1 ? verdict.promise : late.promise;
    },
  });
  const stream = bridge.open({}).stream;
  bridge.sessions({
    stream,
    upsert: [{ id: retained }, { id: other }],
    bootstrapped: true,
  });
  assertEquals(calls.map(({ ids }) => ids), [[retained]]);
  const terminal = { terminal: 41, runID: "run", outcome: "succeeded" };
  verdict.resolve({
    items: [{ id: retained, terminal }, { id: other, terminal }],
  });
  await verdict.promise;
  assertEquals(index.getMetadata(retained)?.activity?.terminal, 41);
  assertEquals(index.getMetadata(other)?.activity?.terminal, undefined);
  bridge.sessions({ stream, bootstrapped: true });
  bridge.close({ stream });
  assertEquals(calls[1].signal.aborted, true);
  late.resolve({ items: [{ id: retained, terminal: { terminal: 42 } }] });
  await late.promise;
  assertEquals(index.getMetadata(retained)?.activity?.terminal, 41);
});
