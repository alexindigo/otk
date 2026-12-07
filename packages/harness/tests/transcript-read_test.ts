// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { ContentReplay } from "../content-replay.ts";
import { HarnessError } from "../types.ts";
import { readTranscriptPage, TranscriptReadRace } from "../transcript-read.ts";

Deno.test("a retired transcript capture carries the next authority, not a failed read", async () => {
  let epoch = 0;
  const replay = new ContentReplay({
    replayops: 1,
    replaybytes: 4096,
    nonce: () => String(++epoch),
    emit() {},
  });
  const race = await assertRejects(() =>
    readTranscriptPage(replay, "s", undefined, async () => {
      const capture = replay.capture("s");
      await Promise.resolve();
      replay.invalidate();
      return capture.seal();
    })
  );
  assert(race instanceof TranscriptReadRace);
  assertEquals(race.witness, {
    owner: { sessionID: "s" },
    version: { generation: 1, revision: 0 },
    clock: { epoch: "2", seq: 0 },
  });
  const failure = new HarnessError("session", "Session unavailable");
  assertStrictEquals(
    await assertRejects(() =>
      readTranscriptPage(replay, "s", undefined, () => Promise.reject(failure))
    ),
    failure,
  );
  const controller = new AbortController();
  controller.abort();
  assertStrictEquals(
    await assertRejects(() =>
      readTranscriptPage(
        replay,
        "s",
        controller.signal,
        () => Promise.reject(controller.signal.reason),
      )
    ),
    controller.signal.reason,
  );
});
