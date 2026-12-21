// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type ClientFrame,
  type LoadCoverage,
  MESSAGE_PAGE_SIZE,
  type ServerFrame,
  type UserMessage,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import {
  applyAuthoritativeHeldPreview,
  olderJoinsNewestRead,
  shouldJoinNewestRead,
} from "../transcript.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import { createTranscripts } from "../transcripts.ts";
import {
  connectRequests,
  fixtureFailure,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const target = { sidecarId: "server", sessionID: "s1" };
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
    heldChunk(
      request: Extract<ClientFrame, { t: "request" }>,
      items: UserMessage[],
      overrides: Partial<LoadCoverage> = {},
    ): Extract<ServerFrame, { t: "load.chunk" }> {
      return {
        t: "load.chunk",
        request: request.ref,
        epoch: connection.viewEpoch,
        load: {
          id: request.ref.key,
          scope: { kind: "session-messages", sessionID: target.sessionID },
          boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
          generation: "pending",
          revision: 0,
          state: "loading",
          ...overrides,
        },
        data: {
          kind: "message-page",
          page: null,
          held: { generation: 0, items },
        },
      };
    },
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

Deno.test("shouldJoinNewestRead identifies clockless cached previews and active newest reads", () => {
  assertEquals(
    shouldJoinNewestRead({
      loading: false,
      missing: false,
      syncState: "cached",
      fetching: false,
      resuming: false,
    }),
    true,
  );
  assertEquals(
    shouldJoinNewestRead({
      loading: true,
      missing: false,
      syncState: "idle",
      fetching: true,
      resuming: false,
    }),
    true,
  );
  assertEquals(
    shouldJoinNewestRead({
      loading: false,
      missing: true,
      syncState: "live",
      fetching: false,
      resuming: false,
    }),
    true,
  );
  assertEquals(
    shouldJoinNewestRead({
      loading: false,
      missing: false,
      syncState: "live",
      fetching: false,
      resuming: true,
    }),
    true,
  );
  assertEquals(
    shouldJoinNewestRead({
      loading: false,
      missing: false,
      syncState: "live",
      fetching: false,
      resuming: false,
    }),
    false,
  );
});

Deno.test("applyAuthoritativeHeldPreview replaces stale cached rows and preserves uncommitted Sends", () => {
  const projection = createTranscriptProjection();
  projection.reconcile([msg("unaffected", 1), msg("reverted-answer", 2)]);
  projection.send({
    intent: {
      clientID: "browser",
      key: "local-send",
    },
    phase: "pending",
    message: msg("local-msg", 3),
  });
  assertEquals(projection.state.messageIDs, [
    "unaffected",
    "reverted-answer",
    "local-msg",
  ]);

  const painted = applyAuthoritativeHeldPreview(projection, [
    msg("unaffected", 1),
  ]);
  assertEquals(painted, true);
  assertEquals(projection.state.messageIDs, ["unaffected", "local-msg"]);

  const cleared = applyAuthoritativeHeldPreview(projection, []);
  assertEquals(cleared, false);
  assertEquals(projection.state.messageIDs, ["local-msg"]);
});

Deno.test("seedHeld authoritatively prunes stale rows from a clockless preview on offscreen revert", async () => {
  const f = fixture();
  try {
    await flush();
    const request = f.requests[0];
    assert(request);
    // Simulate an initial clockless cached preview containing a reverted answer.
    f.transcript.projection.reconcile([msg("unaffected", 1), msg("answer", 2)]);
    f.owner.receive(
      target.sidecarId,
      f.heldChunk(request, [msg("unaffected", 1)]),
      true,
    );
    assertEquals(f.transcript.state.syncState, "cached");
    assertEquals(f.transcript.state.loading, false);
    assertEquals(f.transcript.state.messageIDs, ["unaffected"]);
    assertEquals(f.transcript.state.messagesByID["answer"], undefined);
  } finally {
    f.stop();
  }
});

Deno.test("ensure() on a clockless cached preview joins newest read, honors abort, and exits on terminal error", async () => {
  // 1. Joins in-flight newest read without issuing a duplicate request or spinning on older().
  {
    const f = fixture();
    try {
      await flush();
      assertEquals(f.requests.length, 1);
      const initial = f.requests[0];
      f.owner.receive(
        target.sidecarId,
        f.heldChunk(initial, [msg("m1", 1), msg("m2", 2)]),
        true,
      );
      assertEquals(f.transcript.state.syncState, "cached");
      assertEquals(f.transcript.state.loading, false);

      let settled = false;
      const ensuring = f.transcript.ensure("m1").then(() => {
        settled = true;
      });
      await flush();
      assertEquals(settled, false);
      assertEquals(
        f.requests.length,
        1,
        "ensure() must join the in-flight newest read, not start a second read",
      );

      replyRequest(
        f.connection.rpc,
        initial,
        fixturePage(target.sessionID, [msg("m1", 1), msg("m2", 2)]),
      );
      await ensuring;
      assertEquals(settled, true);
      assertEquals(f.transcript.state.syncState, "live");
    } finally {
      f.stop();
    }
  }

  // 2. AbortSignal cancels ensure() immediately while waiting on the cached preview's newest read.
  {
    const f = fixture();
    try {
      await flush();
      const initial = f.requests[0];
      f.owner.receive(
        target.sidecarId,
        f.heldChunk(initial, [msg("m1", 1)]),
        true,
      );
      const abort = new AbortController();
      const ensuring = f.transcript.ensure("m1", abort.signal);
      await flush();
      abort.abort(new DOMException("cancelled", "AbortError"));
      await assertRejects(() => ensuring, DOMException, "cancelled");
    } finally {
      f.stop();
    }
  }

  // 3. Terminal read failure causes ensure() to exit with the failure instead of spinning.
  {
    const f = fixture();
    try {
      await flush();
      const initial = f.requests[0];
      f.owner.receive(
        target.sidecarId,
        f.heldChunk(initial, [msg("m1", 1)]),
        true,
      );
      const ensuring = f.transcript.ensure("m1");
      await flush();
      replyRequest(
        f.connection.rpc,
        initial,
        undefined,
        fixtureFailure("read.failed"),
      );
      await assertRejects(() => ensuring);
      assert(f.transcript.state.pageError);
      // Calling ensure() again with terminal pageError exits immediately without spinning.
      await assertRejects(() => f.transcript.ensure("m1"));
    } finally {
      f.stop();
    }
  }
});

Deno.test("advisory load.chunk ignores stale/mismatched page.load without throwing Invalid message coverage", async () => {
  const f = fixture();
  try {
    await flush();
    const request = f.requests[0];
    // Deliver a valid MessagePage carrying a mismatched coverage boundary/revision.
    const page = {
      ...fixturePage(target.sessionID, [msg("m1", 1), msg("m2", 2)]),
      load: {
        id: "stale-key",
        scope: {
          kind: "session-messages" as const,
          sessionID: target.sessionID,
        },
        boundary: { kind: "page" as const, limit: MESSAGE_PAGE_SIZE },
        generation: "stale",
        revision: 0,
        state: "complete" as const,
      },
    };
    replyRequest(f.connection.rpc, request, page);
    await flush();
    assertEquals(f.transcript.state.error, undefined);
    assertEquals(f.transcript.state.pageError, undefined);
    assertEquals(f.transcript.state.syncState, "live");
    assertEquals(f.transcript.state.messageIDs, ["m1", "m2"]);
    assertEquals(f.transcript.state.load, undefined);
  } finally {
    f.stop();
  }
});

Deno.test("olderJoinsNewestRead holds older() on the newest read until a baseline exists", () => {
  assertEquals(
    olderJoinsNewestRead({
      hasBaseline: false,
      fetching: true,
      syncState: "idle",
    }),
    true,
  );
  assertEquals(
    olderJoinsNewestRead({
      hasBaseline: false,
      fetching: false,
      syncState: "cached",
    }),
    true,
  );
  assertEquals(
    olderJoinsNewestRead({
      hasBaseline: true,
      fetching: true,
      syncState: "live",
    }),
    false,
  );
  assertEquals(
    olderJoinsNewestRead({
      hasBaseline: false,
      fetching: false,
      syncState: "idle",
    }),
    false,
  );
});

Deno.test("older() on a painted cached preview joins the in-flight newest read instead of repeating it", async () => {
  const f = fixture();
  try {
    await flush();
    assertEquals(f.requests.length, 1);
    const initial = f.requests[0];
    f.owner.receive(
      target.sidecarId,
      f.heldChunk(initial, [msg("m1", 1), msg("m2", 2)]),
      true,
    );
    assertEquals(f.transcript.state.syncState, "cached");
    let settled = false;
    const older = f.transcript.older().then(() => {
      settled = true;
    });
    await flush();
    assertEquals(settled, false);
    assertEquals(
      f.requests.length,
      1,
      "older() must not start a second newest read over a cached preview",
    );
    replyRequest(
      f.connection.rpc,
      initial,
      fixturePage(target.sessionID, [msg("m1", 1), msg("m2", 2)]),
    );
    await older;
    assertEquals(settled, true);
    assertEquals(f.requests.length, 1);
    assertEquals(f.transcript.state.syncState, "live");
  } finally {
    f.stop();
  }
});
