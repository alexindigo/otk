// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

test("V2 session diagnostics use the body replay clock without forcing page replacement", async function errorClock() {
  const frames: { op: string; seq?: number }[] = [];
  const bodyReads: string[] = [];
  const invalidations: unknown[] = [];
  const { host: { core, native } } = await hostedTranscript(
    function read(path) {
      if (path.startsWith("/api/session/ses_diagnostic/message")) {
        bodyReads.push(path);
      }
      return undefined;
    },
    {
      content: (_id, event, clock) =>
        frames.push({ op: event.op, seq: clock?.seq }),
      invalidate(value) {
        invalidations.push(value);
      },
    },
  );
  const id = "opcv2-ses_diagnostic";
  core.subscriptions(id, 1);
  native.transcript.error(id, { revision: 1, observations: [] });
  native.transcript.error(id, { revision: 2, observations: [] });
  assertEquals(frames, [
    { op: "session.error", seq: 1 },
    { op: "session.error", seq: 2 },
  ]);
  assertEquals(invalidations, []);
  assertEquals(bodyReads, []);
});
