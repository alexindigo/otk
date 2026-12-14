// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { registration } from "../registration.ts";
import { assertHostedStartupStopped } from "../../../tests/support/hosted-failures.ts";
import { reportedReads } from "../../../core/reports/reads.ts";
import { cfg } from "../../../tests/support/config.ts";
import { bounded } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";

Deno.test("V2 stop fences stream startup after a held digest bootstrap", async () => {
  const entered = Promise.withResolvers<void>();
  const workerReady = Promise.withResolvers<void>();
  const events: string[] = [];
  function unexpected(): never {
    throw new Error("Native data is not needed for this startup test");
  }
  const digest: NonNullable<Parameters<typeof hostedFixture>[2]["digest"]> = {
    start() {
      events.push("digest.start");
      entered.resolve();
      return workerReady.promise;
    },
    stop() {
      events.push("digest.stop");
      return Promise.resolve();
    },
    release() {},
    catalog: unexpected,
    observe: unexpected,
    deleted: unexpected,
    detail: unexpected,
    transcriptMetadata: unexpected,
    deleteIntent: unexpected,
    scope: unexpected,
    read: unexpected,
  };
  const { harness, messages } = cfg();
  const adapter = hostedFixture(
    registration,
    { serviceFile: "unused", harness, messages },
    { digest },
    testPublication(messages),
    undefined,
    undefined,
    undefined,
    digest,
    undefined,
    (phase) => events.push(phase),
  );
  adapter.native.stream.start = () => {
    events.push("stream.start");
    return Promise.resolve();
  };
  adapter.native.stream.stop = () => {
    events.push("stream.stop");
    return Promise.resolve();
  };
  const sink: NonNullable<Parameters<typeof adapter.core.start>[0]> = {
    connection() {},
    indexReset: unexpected,
    indexUpsert: unexpected,
    indexRemove: unexpected,
    content: unexpected,
    bootstrapComplete: unexpected,
    invalidate: unexpected,
  };
  const starting = adapter.core.start(sink);
  void starting.catch(() => {});
  let stopping: Promise<void> | undefined;
  try {
    await bounded("digest bootstrap entered", entered.promise);
    assertEquals([...reportedReads(adapter.core)!.capabilities].sort(), [
      "forms.feed",
      "permissions.feed",
      "questions.feed",
    ]);
    stopping = adapter.core.stop();
    await bounded("V2 stop while digest readiness is held", stopping);
    assertEquals(events, ["digest.start", "stream.stop", "digest.stop"]);
    workerReady.resolve();
    // Waiting for startup settlement gives a deterministic observation of any
    // stale stream acquisition, without real worker I/O or elapsed assertions.
    await starting.catch(() => {});
    assertEquals(events, ["digest.start", "stream.stop", "digest.stop"]);
    await assertHostedStartupStopped(() => starting);
  } finally {
    workerReady.resolve();
    await starting.catch(() => {});
    await (stopping ?? adapter.core.stop());
  }
});
