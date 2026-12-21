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
  // Explicit owner-changed invalidation accepts matching sessionID + fromInstanceID
  // whether the client still holds the old owner, already saw the new owner, or is unlabelled.
  assertEquals(
    transcriptInvalidationOwner(
      {
        sessionID: "s",
        instanceID: "second",
        fromInstanceID: "host",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      host,
    ),
    second,
  );
  assertEquals(
    transcriptInvalidationOwner(
      {
        sessionID: "s",
        instanceID: "second",
        fromInstanceID: "host",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      second,
    ),
    second,
  );
  assertEquals(
    transcriptInvalidationOwner(
      {
        sessionID: "s",
        instanceID: "second",
        fromInstanceID: "host",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      { sessionID: "s" },
    ),
    second,
  );
  // Reject unrelated owners or incomplete owner-changed frames.
  assertEquals(
    transcriptInvalidationOwner(
      {
        sessionID: "s",
        instanceID: "second",
        fromInstanceID: "host",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      { sessionID: "s", instanceID: "third" },
    ),
    undefined,
  );
  assertEquals(
    transcriptInvalidationOwner(
      {
        instanceID: "second",
        fromInstanceID: "host",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      host,
    ),
    undefined,
  );
  assertEquals(
    transcriptInvalidationOwner(
      {
        sessionID: "s",
        instanceID: "second",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      },
      host,
    ),
    undefined,
  );
});
