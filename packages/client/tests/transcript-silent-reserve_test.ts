// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { ClientFrame, UserMessage } from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import * as transcriptModel from "../transcript.ts";
import { createTranscripts } from "../transcripts.ts";
import {
  connectRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const { shouldShowPagingStatus } = transcriptModel;
const target = { sidecarId: "server", sessionID: "s-reserve" };
const msg = (id: string, created: number): UserMessage => ({
  id,
  sessionID: target.sessionID,
  role: "user",
  time: { created },
  parts: [],
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function fixture() {
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  owner.setDemand({
    scope: { sidecarId: "server", directory: "/p" },
    sessions: [target],
    selected: target,
  });
  const transcript = owner.get(target)!;
  return {
    owner,
    transcript,
    requests,
    connection,
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

async function admitReserve(f: ReturnType<typeof fixture>, count: number) {
  await flush();
  const all = Array.from(
    { length: count },
    (_, i) => msg(`m${String(i).padStart(2, "0")}`, i),
  );
  for (
    const [index, before] of [
      undefined,
      `fixture:${count - 10}`,
      `fixture:${count - 20}`,
    ].entries()
  ) {
    replyRequest(
      f.connection.rpc,
      f.requests[index],
      fixturePage(target.sessionID, all, before),
    );
    await flush();
    f.transcript.viewport({ first: all[count - 3].id, last: all.at(-1)!.id });
    await flush();
  }
  assertEquals(f.requests.length, 3);
  assertEquals(f.transcript.state.olderCursor, `fixture:${count - 30}`);
  return all;
}

Deno.test("shouldShowPagingStatus hides automatic background reserve over painted messages only", () => {
  assertEquals(
    shouldShowPagingStatus({
      automatic: true,
      gapKey: undefined,
      messageCount: 3,
    }),
    false,
  );
  assertEquals(
    shouldShowPagingStatus({
      automatic: true,
      gapKey: undefined,
      messageCount: 0,
    }),
    true,
  );
  assertEquals(
    shouldShowPagingStatus({
      automatic: true,
      gapKey: "gap:1",
      messageCount: 3,
    }),
    true,
  );
  assertEquals(
    shouldShowPagingStatus({
      automatic: false,
      gapKey: undefined,
      messageCount: 3,
    }),
    true,
  );
});

Deno.test("shouldPrefetchOlderEdge requires a usable viewport and an available older page", () => {
  const input = {
    scrollTop: 400,
    viewportHeight: 300,
    hasOlder: true,
    exhausted: false,
    loading: false,
    paging: false,
  };
  const edge = transcriptModel.shouldPrefetchOlderEdge;
  assertEquals(typeof edge, "function");
  assert(edge(input));
  assert(edge({ ...input, scrollTop: 0 }));
  assert(edge({ ...input, scrollTop: 1 }));
  assert(edge({ ...input, scrollTop: 2 }));
  assert(!edge({ ...input, scrollTop: 401 }));
  assert(edge({ ...input, scrollTop: 700, viewportHeight: 700 }));
  assert(!edge({ ...input, scrollTop: 701, viewportHeight: 700 }));
  assert(!edge({ ...input, viewportHeight: 0 }));
  assert(!edge({ ...input, hasOlder: false }));
  assert(!edge({ ...input, exhausted: true }));
  assert(!edge({ ...input, loading: true }));
  assert(!edge({ ...input, paging: true }));
});

Deno.test("shouldShowTopEdgePaging distinguishes explicit demand from proactive prefetch", () => {
  const input = {
    scrollTop: 0,
    viewportHeight: 300,
    hasOlder: true,
    exhausted: false,
    loading: false,
  };
  const edge = transcriptModel.shouldShowTopEdgePaging;
  assert(edge(input));
  assert(!edge({ ...input, following: true }));
  assert(edge({ ...input, following: false }));
  assert(edge({ ...input, scrollTop: 1 }));
  assert(!edge({ ...input, scrollTop: 2 }));
  assert(!edge({ ...input, viewportHeight: 0 }));
  assert(!edge({ ...input, hasOlder: false }));
  assert(!edge({ ...input, exhausted: true }));
  assert(!edge({ ...input, loading: true }));
});

Deno.test("a following viewport at the top keeps reserve silent until the reader takes over", async () => {
  const f = fixture();
  try {
    await admitReserve(f, 35);
    const edge = { scrollTop: 0, viewportHeight: 300 };
    f.transcript.prefetchOlder?.({ ...edge, following: true });
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, false);
    assertEquals(f.transcript.progress?.().text, "");

    f.transcript.prefetchOlder?.({ ...edge, following: false });
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, true);
    assertEquals(f.transcript.progress?.().text, "Loading earlier messages...");
  } finally {
    f.stop();
  }
});

Deno.test("top-edge demand promotes a silent reserve page after pending coverage arrives", async () => {
  const f = fixture();
  try {
    const all = await admitReserve(f, 35);
    f.transcript.prefetchOlder?.({ scrollTop: 401, viewportHeight: 300 });
    assertEquals(f.requests.length, 3);

    f.transcript.prefetchOlder?.({ scrollTop: 400, viewportHeight: 300 });
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, false);
    // The server announces admission before it returns any older bodies.
    const { ref } = f.requests[3];
    f.owner.receive(target.sidecarId, {
      t: "load.chunk",
      request: ref,
      epoch: f.connection.viewEpoch,
      load: {
        id: ref.key,
        scope: { kind: "session-messages", sessionID: target.sessionID },
        boundary: { kind: "page", before: "fixture:5", limit: 10 },
        generation: "pending",
        revision: 0,
        state: "loading",
      },
      data: { kind: "message-page", page: null },
    }, true);
    assertEquals(f.transcript.state.load?.state, "loading");
    f.transcript.prefetchOlder?.({ scrollTop: 0, viewportHeight: 300 });
    assertEquals(f.requests.length, 4);
    assertEquals(f.requests[3].params, {
      sessionID: target.sessionID,
      before: "fixture:5",
    });
    assertEquals(f.transcript.state.paging, true);
    assertEquals(f.transcript.progress?.().text, "Loading earlier messages...");
    replyRequest(
      f.connection.rpc,
      f.requests[3],
      fixturePage(target.sessionID, all, "fixture:5"),
    );
    await flush();
    assertEquals(f.transcript.state.messageIDs, all.map(({ id }) => id));
    assertEquals(f.transcript.state.olderCursor, null);
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, false);
    assertEquals(f.transcript.progress?.().text, "");
  } finally {
    f.stop();
  }
});

Deno.test("top-edge scroll starts explicit paging and does not spin on a stale readingEdge", async () => {
  const f = fixture();
  try {
    // Leave a cursor after the first edge-driven prepend.
    const all = await admitReserve(f, 45);
    const edge = { scrollTop: 0, viewportHeight: 300 };
    f.transcript.prefetchOlder?.(edge);
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, true);
    assertEquals(f.transcript.progress?.().text, "Loading earlier messages...");
    replyRequest(
      f.connection.rpc,
      f.requests[3],
      fixturePage(target.sessionID, all, "fixture:15"),
    );
    await flush();
    assertEquals(f.transcript.state.olderCursor, "fixture:5");
    assertEquals(f.transcript.state.paging, false);
    assertEquals(f.requests.length, 4);

    f.transcript.prefetchOlder?.(edge);
    assertEquals(f.requests.length, 5);
    assertEquals(f.requests[4].params, {
      sessionID: target.sessionID,
      before: "fixture:5",
    });
    assertEquals(f.transcript.state.paging, true);
  } finally {
    f.stop();
  }
});

Deno.test("mid-scroll near-top prefetch consumes readingEdge and fetches one page until layout updates", async () => {
  const f = fixture();
  try {
    const all = await admitReserve(f, 45);
    f.transcript.prefetchOlder?.({ scrollTop: 200, viewportHeight: 300 });
    assertEquals(f.requests.length, 4);
    assertEquals(f.transcript.state.paging, false);
    // More scroll events may arrive against the same layout during the read.
    f.transcript.prefetchOlder?.({ scrollTop: 150, viewportHeight: 300 });
    replyRequest(
      f.connection.rpc,
      f.requests[3],
      fixturePage(target.sessionID, all, "fixture:15"),
    );
    await flush();
    assertEquals(f.transcript.state.olderCursor, "fixture:5");
    assertEquals(f.requests.length, 4);

    f.transcript.prefetchOlder?.({ scrollTop: 200, viewportHeight: 300 });
    assertEquals(f.requests.length, 5);
    assertEquals(f.requests[4].params, {
      sessionID: target.sessionID,
      before: "fixture:5",
    });
    assertEquals(f.transcript.state.paging, false);
  } finally {
    f.stop();
  }
});

Deno.test("automatic background reserve() fetches older messages silently while explicit older() shows paging status", async function silentReserveVsExplicitOlder() {
  const f = fixture();
  try {
    await flush();
    assertEquals(f.requests.length, 1);
    const pagingDuringAuto: boolean[] = [];
    const unsubscribe = f.transcript.subscribe(() => {
      pagingDuringAuto.push(f.transcript.state.paging);
    });

    const all = Array.from(
      { length: 35 },
      (_, i) => msg(`m${String(i).padStart(2, "0")}`, i),
    );
    replyRequest(
      f.connection.rpc,
      f.requests[0],
      fixturePage(target.sessionID, all),
    );
    await flush();
    assertEquals(f.transcript.state.messageIDs.length, 10);
    assertEquals(f.transcript.state.messageIDs[0], "m25");

    // Trigger automatic background reserve() if initial load did not already start it.
    f.transcript.viewport({ first: "m26", last: "m34" });
    await flush();

    assertEquals(
      f.requests.length,
      2,
      "expected automatic reserve() to fetch the older page",
    );
    assertEquals(
      f.transcript.state.paging,
      false,
      "automatic background reserve() must keep state.paging=false over painted messages",
    );
    assertEquals(
      pagingDuringAuto.includes(true),
      false,
      "automatic background reserve() must not flash state.paging=true",
    );

    // Move viewport to the bottom and fulfill the reserve watermark (20 -> 30 messages).
    f.transcript.viewport({ first: "m32", last: "m34" });
    replyRequest(
      f.connection.rpc,
      f.requests[1],
      fixturePage(target.sessionID, all, "fixture:25"),
    );
    await flush();
    assertEquals(f.requests.length, 3);
    assertEquals(f.transcript.state.paging, false);

    replyRequest(
      f.connection.rpc,
      f.requests[2],
      fixturePage(target.sessionID, all, "fixture:15"),
    );
    await flush();
    unsubscribe();

    assertEquals(f.transcript.state.messageIDs.length, 30);
    assertEquals(f.transcript.state.messageIDs[0], "m05");
    assertEquals(f.transcript.state.paging, false);
    assertEquals(pagingDuringAuto.includes(true), false);
    assertEquals(f.requests.length, 3);

    // Explicit user-triggered older() MUST still set state.paging=true while in flight.
    const explicitWork = f.transcript.older();
    assertEquals(f.requests.length, 4);
    assert(
      f.transcript.state.paging,
      "explicit older() must set state.paging=true",
    );

    replyRequest(
      f.connection.rpc,
      f.requests[3],
      fixturePage(target.sessionID, all, "fixture:5"),
    );
    await explicitWork;
    assertEquals(f.transcript.state.paging, false);
    assertEquals(f.transcript.state.messageIDs[0], "m00");
    assertEquals(f.transcript.state.exhausted, true);
  } finally {
    f.stop();
  }
});
