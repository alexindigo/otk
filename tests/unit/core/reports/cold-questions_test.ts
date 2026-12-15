// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { IndexStore } from "../../../../core/index/store.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

Deno.test("a retained question list waits for the route discovered by its cold pull", async function testColdQuestion() {
  const index = new IndexStore();
  const id = "tstv1-cold" as SessionID;
  const resolving = Promise.withResolvers<void>();
  const admission = Promise.withResolvers<void>();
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
    declaredMembers: () => ["questions.list"],
    async readSession() {
      resolving.resolve();
      await admission.promise;
      return { id, workspace: { kind: "directory", path: "/fixture" } };
    },
    readQuestions() {
      bridge.requests({
        stream,
        session: id,
        upsert: [{ id: "question", kind: "question" }],
      });
      return Promise.resolve();
    },
  });
  const { stream } = bridge.open({});
  const pending = bridge.refreshQuestions(id);
  await resolving.promise;
  assertEquals(bridge.requestViews(id), []);
  admission.resolve();
  await pending;
  assertEquals(bridge.requestViews(id).map(({ request }) => request.id), [
    "question",
  ]);
});
