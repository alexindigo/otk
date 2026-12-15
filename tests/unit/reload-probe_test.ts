// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { reloadOutboxProbeIndex } from "../browser/behavior/transport/reload-probe.ts";

Deno.test("reload witness selects the exact outbox probe's position in the result", () => {
  const frame = { t: "request.result" };
  const request = {
    t: "request",
    method: "storage.reconcile",
    params: {
      probes: [
        { kind: "outbox", sessionID: "other", messageID: "message" },
        { kind: "outbox", sessionID: "session", messageID: "other" },
        { kind: "prompt", sessionID: "session", messageID: "message" },
        { kind: "outbox", sessionID: "session", messageID: "message" },
      ],
    },
  };
  assertEquals(reloadOutboxProbeIndex(frame, request, "session", "message"), 3);
  assertEquals(
    reloadOutboxProbeIndex(frame, request, "session", undefined),
    -1,
  );
  assertEquals(reloadOutboxProbeIndex(frame, request, "wrong", "message"), -1);
  assertEquals(
    reloadOutboxProbeIndex(
      { t: "request.progress" },
      request,
      "session",
      "message",
    ),
    -1,
  );
  assertEquals(
    reloadOutboxProbeIndex(
      frame,
      { ...request, method: "session.outbox.status" },
      "session",
      "message",
    ),
    -1,
  );
});
