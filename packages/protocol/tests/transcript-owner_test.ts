// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  compareOwnedTranscriptVersion,
  transcriptInvalidationOwner,
} from "../transcript.ts";

Deno.test("transcript versions order only within the same instance and session", () => {
  const host = { instanceID: "host", sessionID: "s" };
  const second = { ...host, instanceID: "second" };
  const newer = { generation: 1, revision: 0 };
  const older = { generation: 0, revision: 4 };
  assertEquals(compareOwnedTranscriptVersion(host, newer, host, older), 1);
  assertEquals(
    compareOwnedTranscriptVersion(host, newer, second, older),
    undefined,
  );
  assertEquals(
    compareOwnedTranscriptVersion(
      host,
      newer,
      { ...host, sessionID: "t" },
      older,
    ),
    undefined,
  );
  assertEquals(
    transcriptInvalidationOwner({ ...second, version: newer }, host),
    undefined,
  );
  assertEquals(
    transcriptInvalidationOwner({ ...host, version: newer }, {
      sessionID: "s",
    }),
    host,
  );
  assertEquals(
    transcriptInvalidationOwner({ instanceID: "host", version: newer }, host),
    undefined,
  );
});
