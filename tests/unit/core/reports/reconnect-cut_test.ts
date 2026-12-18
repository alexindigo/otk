// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

const session = "tstv1-reconnect" as SessionID;

function reconnectFixture() {
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  publication.bind(function emit() {});
  const order: string[] = [];
  const bridge = createReportBridge({
    sink: {
      invalidate: function invalidate(value) {
        order.push(`invalidate:${value.sessionID}`);
      },
      connection: function connection(state) {
        order.push(`connection:${state}`);
      },
      indexReset: function indexReset() {},
      indexUpsert: function indexUpsert() {},
      indexRemove: function indexRemove() {},
      content: function content() {},
      bootstrapComplete: function bootstrapComplete() {},
    },
    recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    publication,
    now: function now() {
      return 10;
    },
    startGeneration: function startGeneration() {
      return 1;
    },
    diagnostic: function diagnostic() {},
  });
  return { bridge, publication, order, stream: bridge.open({}).stream };
}

Deno.test("a reconnect snapshot retires the pre-outage transcript epoch before connected", function testReconnectCut() {
  const { bridge, publication, order, stream } = reconnectFixture();
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ session, stream, snapshot: { messages: [] } });
    const before = publication.replay.clock(session).epoch;
    bridge.status({ state: "reconnecting" });
    order.length = 0;
    const replacement = bridge.open({}).stream;
    bridge.transcript({
      session,
      stream: replacement,
      snapshot: { messages: [] },
    });
    bridge.status({ state: "connected" });
    assertNotEquals(publication.replay.clock(session).epoch, before);
    const invalidated = order.indexOf(`invalidate:${session}`);
    assert(invalidated >= 0);
    assert(invalidated < order.indexOf("connection:connected"));
  } finally {
    publication.stop();
  }
});

Deno.test("an ordinary snapshot without an outage keeps its epoch", function testNoCut() {
  const { bridge, publication, order, stream } = reconnectFixture();
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ session, stream, snapshot: { messages: [] } });
    const before = publication.replay.clock(session).epoch;
    bridge.transcript({ session, stream, snapshot: { messages: [] } });
    assertEquals(publication.replay.clock(session).epoch, before);
    assertEquals(order.filter((entry) => entry.startsWith("invalidate")), []);
  } finally {
    publication.stop();
  }
});
