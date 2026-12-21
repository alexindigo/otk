// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { RequestFact, SessionID } from "@otk/contract";
import { entityKey } from "@otk/protocol";
import { EntityStates } from "../../../../core/index/entity-states.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { SessionSupervision } from "../../../../core/index/supervision.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { ManualClock } from "../../../support/manual-clock.ts";

Deno.test("live permission evidence starts grace without a viewer or inventory", function testLivePermissionEvidence() {
  const session = "tstv1-live-permission" as SessionID;
  const index = new IndexStore();
  const clock = new ManualClock();
  const states = new EntityStates(
    new SessionSupervision(),
    index,
    () => {},
    clock,
  );
  const stop = index.observe(function supervise(entry) {
    states.session(entry, 0);
  });
  const bridge = createReportBridge({
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    now: clock.now,
    startGeneration: () => 1,
    diagnostic() {},
    declaredMembers: () => ["permissions.list"],
    sink: {
      index,
      indexUpsert: (row) => index.upsertMetadata(row),
      indexReset: (rows) => index.resetMetadata(rows),
      indexRemove: (id) => index.remove(id),
      connection() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
    },
  });
  const catalog = bridge.open({}).stream;
  const { stream } = bridge.open({});
  const other = bridge.open({}).stream;
  const permission: RequestFact = {
    kind: "permission",
    id: "per_live",
    options: [{ id: "once", label: "Allow once", kind: "allow_once" }],
  };
  const key = entityKey("session", session);
  function expectEvidence(keys: string[]) {
    const row = index.getMetadata(session);
    assertEquals(row?.activity?.permissions, { keys, fresh: keys.length > 0 });
    assertEquals(row?.activityAuthority, "unknown");
  }
  try {
    bridge.sessions({
      stream: catalog,
      upsert: [{
        id: session,
        workspace: { kind: "directory", path: "/fixture" },
        activityAuthority: "current",
      }],
      activity: [{
        session,
        state: "busy",
        work: { keys: ["run"], fresh: true },
      }],
    });
    assertEquals(index.getMetadata(session)?.status, "busy");
    assertEquals(states.get(key)?.state, "working");

    bridge.requests({ stream, session, upsert: [permission] });
    expectEvidence([]);
    assertEquals(index.getMetadata(session)?.attention.permissions, 1);
    assertEquals(clock.pending, 0);

    const live = { ...permission, fresh: true };
    bridge.requests({
      stream,
      session,
      upsert: [live, { ...permission, id: "per_plain" }],
    });
    expectEvidence([permission.id]);
    assertEquals(states.get(key)?.state, "working");
    assertEquals(clock.pending, 1);
    clock.runNext();
    assertEquals(states.get(key)?.state, "blocked");
    assertEquals(states.get(key)?.cause, "permission");

    bridge.requests({ stream, session, remove: [permission.id] });
    expectEvidence([]);
    assertEquals(index.getMetadata(session)?.attention.permissions, 1);
    assertEquals(states.get(key)?.state, "working");

    bridge.requests({ stream, session, upsert: [live] });
    bridge.requests({ stream: other, session, upsert: [live] });
    bridge.requests({
      stream,
      session,
      upsert: [{ ...permission, fresh: false }],
    });
    expectEvidence([permission.id]);
    bridge.close({ stream: other });
    expectEvidence([]);
    assertEquals(index.getMetadata(session)?.attention.permissions, 2);
    assertEquals(states.get(key)?.state, "working");
  } finally {
    stop();
    states.close();
    bridge.close({ stream });
    bridge.close({ stream: catalog });
  }
});
