// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID, SessionsReport } from "@otk/contract";
import { IndexStore } from "../../../../core/index/store.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

const omitted = "tstv1-omitted" as SessionID;
const retained = "tstv1-retained" as SessionID;

for (const authority of ["current", "stale", "unknown", undefined] as const) {
  Deno.test(`activity inventory ${authority ?? "absent"} clears only proven idle sessions`, function testActivityInventory() {
    const index = new IndexStore();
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
      publication: new TranscriptPublication({
        replayops: 4,
        replaybytes: 100,
      }),
      now: Date.now,
      startGeneration: () => 1,
      diagnostic() {},
    });
    const { stream } = bridge.open({});
    const retry = { attempt: 1, message: "Retrying", next: 100 };
    bridge.sessions({
      stream,
      upsert: [
        {
          id: omitted,
          retry,
          activity: { session: omitted, state: "retrying" },
        },
        { id: retained, activity: { session: retained, state: "busy" } },
      ],
    });
    const report: SessionsReport = {
      stream,
      activity: [{ session: retained, state: "busy" }],
      ...(authority ? { activityComplete: { authority } } : {}),
    };
    bridge.sessions(report);
    assertEquals(index.getMetadata(retained)?.status, "busy");
    assertEquals(
      index.getMetadata(omitted)?.status,
      authority === "current" ? "idle" : "retry",
    );
    assertEquals(
      index.getMetadata(omitted)?.retry,
      authority === "current" ? undefined : retry,
    );
  });
}
