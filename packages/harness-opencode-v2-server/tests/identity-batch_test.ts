// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { NativeReadLane } from "../read-admission.ts";
import { registration } from "../registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { test } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";

test("V2 hosted identity batches preserve native read admission", async function v2IdentityAdmission() {
  const { harness, messages } = cfg();
  const signal = new AbortController().signal;
  const id = "opcv2-ses_one" as SessionID;
  const host = hostedFixture(
    registration,
    { serviceFile: "unused", harness, messages },
    {},
    testPublication(messages),
  );
  const lanes: NativeReadLane[] = [];
  Object.defineProperty(host.native.stream, "client", {
    value: {
      read(_run: unknown, readSignal: AbortSignal, lane: NativeReadLane) {
        assertEquals(readSignal.aborted, false);
        lanes.push(lane);
        return Promise.resolve({
          id: "ses_one",
          location: { directory: "/repo" },
        });
      },
    },
  });
  try {
    const first = await host.native.sessions.identities(
      { ids: [id] },
      { signal },
    );
    assertEquals(first, {
      items: [{ id, workspace: { kind: "directory", path: "/repo" } }],
    });
    assertEquals(lanes, ["interactive"]);
  } finally {
    await host.core.stop();
  }
});
