// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { DigestPort, NativeReadLane } from "@otk/harness";
import { OpencodeV2ServerAdapter } from "@otk/harness-opencode-v2-server";
import { cfg } from "../../../tests/support/config.ts";
import { test } from "../../../tests/support/resources.ts";
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";

test("V2 identity batches preserve default and background admission", async function v2IdentityAdmission() {
  const { harness, messages } = cfg();
  const config = { serviceFile: "unused", harness, messages };
  const signal = new AbortController().signal;
  const id = "opcv2-ses_one";
  const unexpected = () => {
    throw new Error("Unexpected digest operation");
  };
  const priorities: string[] = [];
  const digest: DigestPort = {
    start: unexpected,
    catalog: unexpected,
    read(kind, input, options) {
      assertEquals(kind, "identity.batch");
      assertEquals(input, { ids: [id] });
      assertEquals(options.signal, signal);
      priorities.push(options.priority);
      return Promise.resolve([] as never);
    },
    detail: unexpected,
    transcriptMetadata: unexpected,
    observe: unexpected,
    scope: unexpected,
    release: unexpected,
    deleted: unexpected,
    deleteIntent: unexpected,
    stop: () => Promise.resolve(),
  };
  const worker = withTestReports(
    OpencodeV2ServerAdapter,
    config,
    testPublication(messages),
    undefined,
    undefined,
    unexpected,
    digest,
  );
  const native = withTestReports(
    OpencodeV2ServerAdapter,
    config,
    testPublication(messages),
  );
  const lanes: NativeReadLane[] = [];
  Object.defineProperty(native.stream, "client", {
    value: {
      read(_run: unknown, readSignal: AbortSignal, lane: NativeReadLane) {
        assertEquals(readSignal, signal);
        lanes.push(lane);
        return Promise.resolve({
          id: "ses_one",
          location: { directory: "/repo" },
        });
      },
    },
  });
  try {
    for (const adapter of [worker, native]) {
      await adapter.core.identities([id], signal);
      await adapter.core.identities([id], signal, "background");
    }
    assertEquals(priorities, ["user", "background"]);
    assertEquals(lanes, ["interactive", "background"]);
  } finally {
    await worker.core.stop();
    await native.core.stop();
  }
});
