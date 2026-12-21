// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

test("V2 first normal metadata observation establishes authority without retiring an opening page", async function initialBoundary() {
  const bodyReads: string[] = [];
  const notices: unknown[] = [];
  const { host: { core, native } } = await hostedTranscript(
    function read(path) {
      if (path.startsWith("/api/session/ses_initial/message")) {
        bodyReads.push(path);
      }
      return undefined;
    },
    {
      invalidate(value) {
        notices.push(value);
      },
    },
  );

  const raw = {
    id: "ses_initial",
    projectID: "global",
    location: { directory: "/project" },
    time: { created: 1, updated: 1 },
  } as Parameters<typeof native.transcript.observe>[0];
  core.subscriptions("opcv2-ses_initial", 1);
  // Feed the raw native metadata without a public read's body acquisition.
  // The invalidation assertions observe the host's sink, not the adapter.
  native.transcript.observe(raw);
  assertEquals(notices, []);
  native.transcript.observe({ ...raw, revert: { messageID: "msg_boundary" } });
  assertEquals(notices.length, 1);
  assertEquals(bodyReads, []);
});
