// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import {
  type AssistantMessage,
  type ClientFrame,
  type ClockedContent,
  type Message,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  type Part,
  type ServerFrame,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import type { OperationReport } from "../failure-features.ts";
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

const target = { sidecarId: "server", sessionID: "a" };
const policy = { ...fixtureMessagePolicy, bridgepages: 2 };
const messages = (count: number): Message[] =>
  Array.from({ length: count }, (_, i) => ({
    id: String(i),
    sessionID: "a",
    role: "user",
    time: { created: i },
    parts: [],
  }));
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function fixture(settings = policy) {
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const notices: OperationReport[] = [];
  const retired: OperationReport[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: settings });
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
    reportOperation(report) {
      notices.push(report);
      return () => retired.push(report);
    },
  });
  owner.setDemand({
    scope: { sidecarId: "server", directory: "/a" },
    sessions: [target],
    selected: target,
  });
  const transcript = owner.get(target)!;
  const next = () => {
    const request = requests.shift();
    assert(request, "expected a queued history boundary");
    return request;
  };
  const reply = async (count: number, change?: (page: MessagePage) => void) => {
    await flush();
    const request = next();
    const page = fixturePage(
      "a",
      messages(count),
      (request.params as { before?: string }).before,
    );
    change?.(page);
    replyRequest(connection.rpc, request, page);
    await flush();
    return request;
  };
  return {
    owner,
    transcript,
    requests,
    notices,
    retired,
    next,
    reply,
    connection,
    receive(seq: number, event: ClockedContent["event"]) {
      const clock = { epoch: "fixture", seq };
      owner.receive(
        "server",
        { t: "content", sessionID: "a", clock, event },
        true,
      );
      return { clock, event };
    },
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

Deno.test("newest transcript recovery survives repeat outages and a harness reconnect", async () => {
  const retryms = 10;
  const f = fixture({ ...policy, retryms });
  function fail() {
    replyRequest(
      f.connection.rpc,
      f.next(),
      undefined,
      fixtureFailure("native.unavailable"),
    );
  }
  function harness(state: "connected" | "reconnecting") {
    f.owner.receive("server", { t: "harness", state }, true);
  }
  function tick(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  try {
    await f.reply(1);
    const a = f.transcript;
    const painted = a.state.messagesByID["0"];
    const refetch = a.refetch();
    await flush();
    fail();
    await refetch;
    assertEquals(f.notices, []);
    assertEquals(a.state.continuity, "missing");
    assertStrictEquals(a.state.messagesByID["0"], painted);
    await tick(retryms);
    fail();
    await flush();
    assertEquals(f.notices, []);
    await tick(retryms * 2);
    harness("reconnecting");
    fail();
    await flush();
    harness("connected");
    await tick(0);
    assertEquals(f.requests.length, 1, "the reconnect rearms the waiting read");
    await f.reply(2);
    assertEquals(a.state.continuity, "ready");
    assertEquals(a.state.messageIDs, ["0", "1"]);
    assertEquals(f.notices, []);
  } finally {
    f.stop();
  }
});

Deno.test("warm newest and automatic earlier failures stay quiet", async () => {
  const f = fixture();
  try {
    f.transcript.temperature("warm");
    const unavailable = fixtureFailure("native.unavailable");
    await flush();
    replyRequest(f.connection.rpc, f.next(), undefined, unavailable);
    await flush();
    assertEquals(f.notices, []);
    assertEquals(f.transcript.state.loading, true);
    const retry = f.transcript.refetch();
    await f.reply(20);
    await retry;
    assertEquals(
      (f.requests[0]?.params as { before?: string }).before,
      "fixture:10",
    );
    replyRequest(f.connection.rpc, f.next(), undefined, unavailable);
    await flush();
    assertEquals(f.notices, []);
    assertEquals(f.transcript.state.messageIDs.length, 10);
  } finally {
    f.stop();
  }
});

Deno.test("a screen read notice retires on recovery, cooling and stop", async () => {
  const f = fixture();
  async function refuse() {
    await flush();
    replyRequest(f.connection.rpc, f.next(), undefined, fixtureFailure());
    await flush();
  }
  try {
    await refuse();
    const a = f.transcript;
    assertEquals(f.notices.length, 1);
    const recover = a.refetch();
    await f.reply(1);
    await recover;
    assertEquals(f.retired, f.notices);
    const failed = a.refetch();
    await refuse();
    await failed;
    a.temperature("warm");
    assertEquals(f.retired, f.notices);
    a.temperature("screen");
    const failedAgain = a.refetch();
    await refuse();
    await failedAgain;
    a.stop();
    assertEquals(f.retired.length, 3);
  } finally {
    f.stop();
  }
});

Deno.test("a true missing screen session leaves a refusal and never retries", async () => {
  const f = fixture({ ...policy, retryms: 5 });
  try {
    await flush();
    replyRequest(
      f.connection.rpc,
      f.next(),
      undefined,
      fixtureFailure("session.missing"),
    );
    await flush();
    assert(f.transcript.state.pageError);
    assertEquals(f.notices.length, 1);
    await f.transcript.refetch();
    f.owner.receive("server", { t: "harness", state: "reconnecting" }, true);
    f.owner.receive("server", { t: "harness", state: "connected" }, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("a streamed body stays painted until its silent coverage retry settles", async () => {
  const f = fixture({ ...policy, retryms: 10 });
  try {
    await flush();
    const request = f.next();
    const page = fixturePage("a", messages(1));
    f.owner.receive("server", {
      t: "load.chunk",
      request: request.ref,
      epoch: f.connection.viewEpoch,
      load: {
        id: request.ref.key,
        scope: { kind: "session-messages", sessionID: "a" },
        boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
        generation: "fixture",
        revision: 1,
        state: "loading",
      },
      data: { kind: "message-page", page },
    }, true);
    await flush();
    assertEquals(f.transcript.state.messageIDs, ["0"]);
    replyRequest(
      f.connection.rpc,
      request,
      undefined,
      fixtureFailure("native.unavailable"),
    );
    await flush();
    assertEquals(f.notices, []);
    assertEquals(f.transcript.state.messageIDs, ["0"]);
    assertEquals(f.transcript.state.continuity, "missing");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await f.reply(2);
    assertEquals(f.transcript.state.continuity, "ready");
    assertEquals(f.transcript.state.messageIDs, ["0", "1"]);
  } finally {
    f.stop();
  }
});

Deno.test("a failed bounded bridge keeps both ranges and retries the same frontier", async () => {
  const f = fixture();
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript, retained = a.state.messagesByID["25"];
    const snapshots: { ids: string[]; gap?: string; retained?: Message }[] = [];
    const release = a.subscribe((state) =>
      snapshots.push({
        ids: [...state.messageIDs],
        gap: state.gaps[0]?.state,
        retained: state.messagesByID["25"],
      })
    );
    const newest = a.refetch();
    const request = await f.reply(90);
    assertEquals(
      (request.params as { retryRecovery?: boolean }).retryRecovery,
      true,
    );
    await newest;
    assert(
      snapshots.some(({ ids, gap }) => ids.includes("89") && gap === "idle"),
    );
    const bridge = a.bridge();
    assertStrictEquals(a.bridge(), bridge);
    for (const before of [80, 70]) {
      assertEquals(
        ((await f.reply(90)).params as { before?: string }).before,
        `fixture:${before}`,
      );
    }
    await bridge;
    assertEquals(
      f.requests.length,
      0,
      "no automatic batch beyond the configured limit",
    );
    assertEquals(a.state.gaps[0].state, "idle");
    const key = a.state.gaps[0].key;
    const failed = a.bridge(key);
    replyRequest(f.connection.rpc, f.next(), undefined, fixtureFailure());
    await failed;
    assertEquals(a.state.gaps[0].state, "failed");
    assert(a.state.gaps[0].failure);
    assert(snapshots.every(({ retained: body }) => body === retained));
    release();
  } finally {
    f.stop();
  }
});

Deno.test("parking retained history while an earlier page is in flight is not a read failure", async () => {
  const f = fixture();
  try {
    const a = f.transcript;
    await f.reply(90);
    await f.reply(90);
    while (a.state.messageIDs.length <= 50) {
      const read = a.older();
      await f.reply(90);
      await read;
    }
    const read = a.older();
    await flush();
    a.temperature("warm", true);
    await f.reply(90);
    await read;
    assertEquals(a.state.pageError, undefined);
  } finally {
    f.stop();
  }
});

Deno.test("ensure observes its target before warm retention can trim a delivered page", async () => {
  const f = fixture();
  let saving: Promise<void> | undefined;
  try {
    const a = f.transcript;
    await f.reply(60);
    await f.reply(60);
    a.temperature("warm", true);
    // The automatic 50-row reserve stops one page short of the target.
    for (let i = 0; i < 3; i++) await f.reply(60);
    assertEquals(a.state.messageIDs.length, 50);
    let consumed = false;
    saving = a.ensure("0").then(() => {
      consumed = !!a.state.messagesByID["0"];
    });
    void saving.catch(() => {});
    await f.reply(60);
    await flush();
    assert(consumed, "the awaiting reader can use the body");
    await saving;
  } finally {
    f.stop();
    await saving?.catch(() => {});
  }
});

Deno.test("catchup removes a retained row and deduplicates an upsert in the page", async () => {
  const f = fixture();
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript, unchanged = a.state.messagesByID["25"];
    const observed: string[][] = [];
    const release = a.subscribe((state) =>
      observed.push([...state.messageIDs])
    );
    const work = a.refetch();
    await f.reply(40, (page) => {
      page.clock = { epoch: "fixture", seq: 2 };
      page.catchup = [
        {
          clock: { epoch: "fixture", seq: 1 },
          event: { op: "message.upsert", message: page.items[0] },
        },
        { clock: page.clock, event: { op: "message.remove", messageID: "24" } },
      ];
    });
    await work;
    release();
    assertEquals(a.state.messagesByID["24"], undefined);
    assertStrictEquals(a.state.messagesByID["25"], unchanged);
    assert(
      observed.every((ids) =>
        ids.includes("25") && ids.filter((id) => id === "30").length === 1
      ),
    );
  } finally {
    f.stop();
  }
});

Deno.test("older-page header catchup preserves a retained completed Work tool at the live clock", async () => {
  const f = fixture();
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript;
    const receive = (seq: number, event: ClockedContent["event"]) => {
      const clock = { epoch: "fixture", seq };
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock,
        event,
      }, true);
      return { clock, event };
    };
    const step: AssistantMessage = {
      id: "40",
      sessionID: "a",
      role: "assistant",
      replyTo: "39",
      model: { provider: "test", model: "test" },
      agent: "build",
      time: { created: 40 },
      tokens: {
        input: 1,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    };
    const work: Part = {
      kind: "tool",
      id: "work-part",
      call: {
        tool: "external",
        name: "Work",
        callID: "work-call",
        status: "completed",
        summary: "Check the fixture",
        output: "Fixture checked",
        time: { start: 41, end: 42 },
      },
    };
    receive(1, { op: "message.upsert", message: step });
    const { clock: from } = receive(2, {
      op: "part.upsert",
      messageID: step.id,
      part: work,
    });

    assertEquals(a.state.messagesByID["10"], undefined);
    const older = a.older();
    await flush();
    const request = f.next();
    const before = (request.params as { before?: string }).before;
    assertEquals(before, "fixture:20");
    const page = fixturePage("a", messages(40), before, undefined, from);
    assert(!page.items.some(({ id }) => id === step.id));

    // Both events arrive live before the older page returns them in catchup.
    const header = { ...step, time: { created: 40, completed: 43 } };
    const text: Part = {
      kind: "text",
      id: "late-text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Checked." }] }],
    };
    const tail = {
      ...header,
      id: "41",
      time: { created: 44, completed: 45 },
      parts: [text],
    };
    const finished = receive(3, { op: "message.upsert", message: header });
    const appended = receive(4, { op: "message.upsert", message: tail });
    page.clock = appended.clock;
    page.catchup = [finished, appended];
    const reply = () => a.state.repliesByID["reply:39"];
    assertEquals(a.state.clock, page.clock);
    assertEquals(a.state.messagesByID[step.id].parts, [work]);
    assertEquals(reply().message.parts, [work, text]);

    replyRequest(f.connection.rpc, request, page);
    await older;
    assert(a.state.messagesByID["10"], "older history must load");
    assertEquals(a.state.olderCursor, "fixture:10");
    assertEquals(
      a.state.messagesByID[step.id].parts,
      [work],
      "canonical source",
    );
    assertEquals(reply().message.parts, [work, text], "grouped reply");
  } finally {
    f.stop();
  }
});

Deno.test("an older snapshot cannot restore a row deleted after its content clock", async () => {
  const f = fixture();
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript;
    const older = a.older();
    f.receive(1, { op: "message.remove", messageID: "15" });
    await f.reply(40);
    await older;
    assert(a.state.messagesByID["14"], "the older page still paints");
    assertEquals(a.state.messagesByID["15"], undefined);
  } finally {
    f.stop();
  }
});

Deno.test("a bridge omission cannot delete a retained row updated after the page clock", async () => {
  const f = fixture();
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript;
    assert(a.state.messagesByID["35"]);
    const newest = a.refetch();
    await f.reply(60);
    await newest;
    const bridge = a.bridge();
    await f.reply(60); // 40-49
    const fresh = { ...messages(60)[35], time: { created: 35, updated: 61 } };
    f.receive(1, { op: "message.upsert", message: fresh });
    await f.reply(60, (page) => {
      assert(page.items.some(({ id }) => id === "35"));
      page.items = page.items.filter(({ id }) => id !== "35");
    });
    await bridge;
    assertEquals(a.state.messagesByID["35"]?.time, fresh.time);
  } finally {
    f.stop();
  }
});

Deno.test("a catchup-only row joins the acquired earlier page", async () => {
  const f = fixture();
  let ensuring: Promise<void> | undefined;
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript;
    const earlier = a.older();
    const message = {
      ...messages(40)[15],
      id: "catchup",
      time: { created: 15.5 },
    };
    await f.reply(40, (page) => {
      page.clock = { epoch: "fixture", seq: 1 };
      page.catchup = [{
        clock: page.clock,
        event: { op: "message.upsert", message },
      }];
    });
    await earlier;
    assertEquals(a.state.messagesByID[message.id], message);
    let ready = false;
    ensuring = a.ensure(message.id).then(() => {
      ready = true;
    });
    void ensuring.catch(() => {});
    await flush();
    assert(
      ready,
      "a consumer can use the acquired catchup body without another page",
    );
  } finally {
    f.stop();
    await ensuring?.catch(() => {});
  }
});

Deno.test("a bridge cannot treat an admitted catchup body as an omission", async () => {
  const f = fixture();
  const replace = (page: MessagePage) => {
    page.version = { generation: 1, revision: 0 };
  };
  try {
    await f.reply(40);
    await f.reply(40);
    const a = f.transcript;
    const newest = a.refetch();
    await f.reply(60, replace);
    await newest;
    const bridge = a.bridge();
    await f.reply(60, replace);
    const incoming = {
      ...messages(60)[35],
      time: { created: 35, updated: 61 },
    };
    await f.reply(60, (page) => {
      replace(page);
      page.items = page.items.filter(({ id }) => id !== "35");
      page.clock = { epoch: "fixture", seq: 1 };
      page.catchup = [{
        clock: page.clock,
        event: { op: "message.upsert", message: incoming },
      }];
    });
    await bridge;
    assertEquals(a.state.messagesByID["35"]?.time, incoming.time);
  } finally {
    f.stop();
  }
});

Deno.test("initial invalidation fences old authority and later invalidation retains the acquired history", async () => {
  const f = fixture();
  try {
    const a = f.transcript;
    const invalidate = (revision: number) =>
      f.owner.receive("server", {
        t: "transcript.invalidated",
        sessionID: "a",
        version: { generation: 0, revision },
      }, true);
    invalidate(1);
    await f.reply(40);
    assertEquals(a.state.messageIDs, []);
    for (let i = 0; i < 2; i++) {
      await f.reply(40, (page) => {
        page.version.revision = 1;
      });
    }
    const retained = a.state.messagesByID["25"];
    assert(retained);
    const observed: Message[] = [];
    const release = a.subscribe((state) =>
      observed.push(state.messagesByID["25"])
    );
    invalidate(2);
    await f.reply(41, (page) => {
      page.version.revision = 2;
    });
    assertEquals(a.state.version?.revision, 2);
    assert(a.state.messagesByID["40"]);
    assert(
      observed.length > 0 && observed.every((message) => message === retained),
    );
    const retry = a.refetch();
    replyRequest(f.connection.rpc, f.next(), undefined, fixtureFailure());
    await retry;
    assert(a.state.pageError);
    assertStrictEquals(a.state.messagesByID["25"], retained);
    release();
  } finally {
    f.stop();
  }
});

Deno.test("owner-changed invalidation resets producer version/clock and reloads baseline from new instance", async () => {
  const f = fixture();
  try {
    const a = f.transcript;
    await f.reply(5, (page) => {
      page.version = { generation: 5, revision: 3 };
      page.clock = { epoch: "old-owner", seq: 4 };
      page.from = { epoch: "old-owner", seq: 4 };
      page.session = { ...page.session, owner: "gen1" };
    });
    assertEquals(a.state.info?.owner, "gen1");
    assertEquals(a.state.version, { generation: 5, revision: 3 });

    // Hand off ownership from gen1 -> gen2 with a LOWER version on gen2.
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "gen2",
      fromInstanceID: "gen1",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);

    // A stale racing reply from gen1 is rejected as superseded.
    await f.reply(5, (page) => {
      page.version = { generation: 5, revision: 4 };
      page.session = { ...page.session, owner: "gen1" };
    });
    assertEquals(a.state.info?.owner, "gen1");

    // Reload from gen2 at lower version {0, 1} succeeds and updates owner cleanly.
    await f.reply(6, (page) => {
      page.version = { generation: 0, revision: 1 };
      page.clock = { epoch: "new-owner", seq: 1 };
      page.from = { epoch: "new-owner", seq: 1 };
      page.session = { ...page.session, owner: "gen2" };
    });
    assertEquals(a.state.info?.owner, "gen2");
    assertEquals(a.state.version, { generation: 0, revision: 1 });
    assertEquals(a.state.continuity, "ready");
    assert(a.state.messagesByID["5"]);
  } finally {
    f.stop();
  }
});

Deno.test("exhausted owner-mismatch retry settles newest-page demand and recovers on later read", async () => {
  const f = fixture();
  try {
    const a = f.transcript;
    await f.reply(3, (page) => {
      page.version = { generation: 1, revision: 1 };
      page.clock = { epoch: "e1", seq: 1 };
      page.from = { epoch: "e1", seq: 1 };
      page.session = { ...page.session, owner: "gen1" };
    });
    assertEquals(a.state.info?.owner, "gen1");

    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "gen2",
      fromInstanceID: "gen1",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);

    const waiter = a.latest();
    waiter.catch(() => {});
    // 1st response still stamped gen1 -> triggers single immediate retry.
    await f.reply(3, (page) => {
      page.version = { generation: 1, revision: 2 };
      page.session = { ...page.session, owner: "gen1" };
    });
    // Immediate retry must have been issued.
    assertEquals(f.requests.length, 1);
    assertEquals(a.state.loading, true);

    // 2nd response ALSO stamped gen1 -> retry exhausted, settles with recoverable error!
    await f.reply(3, (page) => {
      page.version = { generation: 1, revision: 3 };
      page.session = { ...page.session, owner: "gen1" };
    });
    assertEquals(a.state.loading, false);
    assert(a.state.error !== undefined);
    await assertRejects(() => waiter);

    // Later refetch returning gen2 recovers cleanly.
    const recover = a.refetch();
    await f.reply(4, (page) => {
      page.version = { generation: 0, revision: 1 };
      page.clock = { epoch: "e2", seq: 1 };
      page.from = { epoch: "e2", seq: 1 };
      page.session = { ...page.session, owner: "gen2" };
    });
    await recover;
    assertEquals(a.state.info?.owner, "gen2");
    assertEquals(a.state.continuity, "ready");
    assertEquals(a.state.error, undefined);

    // Exhaust retry budget, then verify a fresh read lifetime (welcome) resets it.
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "gen3",
      fromInstanceID: "gen2",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);
    await f.reply(4, (page) => {
      page.version = { generation: 0, revision: 2 };
      page.session = { ...page.session, owner: "gen2" };
    });
    await f.reply(4, (page) => {
      page.version = { generation: 0, revision: 3 };
      page.session = { ...page.session, owner: "gen2" };
    });
    assertEquals(a.state.loading, false);
    assert(a.state.error !== undefined);

    f.owner.receive("server", {
      t: "welcome",
      messages: policy,
    } as ServerFrame, true);
    await f.reply(4, (page) => {
      page.version = { generation: 0, revision: 1 };
      page.clock = { epoch: "e3", seq: 1 };
      page.from = { epoch: "e3", seq: 1 };
      page.session = { ...page.session, owner: "gen3" };
    });
    assertEquals(a.state.info?.owner, "gen3");
    assertEquals(a.state.continuity, "ready");
  } finally {
    f.stop();
  }
});

Deno.test("consecutive owner-changed handoffs A->B->C match against latest pending owner before B settles", async () => {
  const f = fixture();
  try {
    const a = f.transcript;
    await f.reply(4, (page) => {
      page.version = { generation: 2, revision: 1 };
      page.clock = { epoch: "e1", seq: 1 };
      page.from = { epoch: "e1", seq: 1 };
      page.session = { ...page.session, owner: "gen1" };
    });
    assertEquals(a.state.info?.owner, "gen1");

    // Handoff 1: gen1 -> gen2 (no page from gen2 arrives before next handoff).
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "gen2",
      fromInstanceID: "gen1",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);
    // Last accepted page from gen1 stays visible while waiting.
    assertEquals(a.state.info?.owner, "gen1");

    // Handoff 2: gen2 -> gen3 arrives before gen2 page settles!
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "gen3",
      fromInstanceID: "gen2",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);
    assertEquals(a.state.info?.owner, "gen1");

    // Discard the aborted gen2 boundary request; reply to the active gen3 request.
    await flush();
    f.next();
    await f.reply(5, (page) => {
      page.version = { generation: 0, revision: 1 };
      page.clock = { epoch: "e3", seq: 1 };
      page.from = { epoch: "e3", seq: 1 };
      page.session = { ...page.session, owner: "gen3" };
    });
    assertEquals(a.state.info?.owner, "gen3");
    assertEquals(a.state.continuity, "ready");
    assert(a.state.messagesByID["4"]);
  } finally {
    f.stop();
  }
});

Deno.test("continuity recovery replaces an invalidated in-flight recovery", async () => {
  const f = fixture();
  const waitForRetry = async () => {
    await new Promise((resolve) => setTimeout(resolve, policy.retryms));
    await flush();
  };
  const invalidate = () =>
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 1 },
      event: { op: "stream.reconcile" },
    }, true);
  try {
    await f.reply(10);
    invalidate();
    await waitForRetry();
    const cancelled = f.next();
    invalidate();
    await waitForRetry();
    const replacement = await f.reply(10);
    assert(cancelled.ref.key !== replacement.ref.key);
    assertEquals(f.transcript.state.continuity, "ready");
  } finally {
    f.stop();
  }
});

Deno.test("a retained boundary reopens a warm stopped transcript without settling native recovery", async () => {
  const f = fixture();
  const cancellation = new AbortController();
  let latest: Promise<void> | undefined;
  try {
    const a = f.transcript;
    const original = await f.reply(1, (page) => {
      page.items[0].parts = [{
        id: "text",
        kind: "text",
        synthetic: false,
        blocks: [{ b: "paragraph", inline: [{ i: "text", text: "finished" }] }],
      }];
    });
    const body = a.state.messagesByID["0"];
    const { clock, version } = a.state;
    await a.latest();
    const scope = { sidecarId: target.sidecarId, directory: "/a" };
    f.owner.setDemand({ scope, sessions: [target] });
    assertEquals(a.state.temperature, "warm");
    const stop = f.receive(1, { op: "stream.reconcile" });
    f.owner.setDemand({ scope, sessions: [target], selected: target });
    assertStrictEquals(f.owner.get(target), a);
    await new Promise((resolve) => setTimeout(resolve, policy.retryms));
    await flush();
    const recovery = f.next();
    assertEquals(a.state.continuity, "missing");
    let settled = false;
    latest = a.latest(cancellation.signal).then(() => {
      settled = true;
    });
    const chunk: Extract<ServerFrame, { t: "load.chunk" }> = {
      t: "load.chunk",
      request: recovery.ref,
      epoch: f.connection.viewEpoch,
      load: {
        id: recovery.ref.key,
        scope: { kind: "session-messages", sessionID: target.sessionID },
        boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
        generation: "pending",
        revision: 0,
        state: "loading",
      },
      data: {
        kind: "message-page",
        page: null,
        // Unversioned retained history can certify display, not replace a
        // body this browser already acquired from native.
        held: { generation: 0, items: [{ ...body, parts: [] }] },
      },
    };
    f.owner.receive(
      target.sidecarId,
      {
        ...chunk,
        request: original.ref,
        load: { ...chunk.load, id: original.ref.key },
      },
      true,
    );
    assertEquals(a.state.load, undefined, "the replaced request cannot paint");
    f.owner.receive(target.sidecarId, chunk, true);
    assertEquals(a.state.load, chunk.load);
    assertObjectMatch(a.state, { retainedPreview: true });
    assertStrictEquals(a.state.messagesByID["0"], body);
    assertEquals(a.state.loading, true, "native acquisition is still pending");
    assertEquals(a.state.continuity, "missing");
    assertEquals(a.state.clock, clock);
    assertEquals(a.state.version, version);
    await flush();
    assertEquals(settled, false, "retained preview cannot settle Latest");
    assertEquals(f.requests, [], "preview does not acquire another boundary");

    replyRequest(
      f.connection.rpc,
      recovery,
      fixturePage("a", [body], undefined, undefined, stop.clock),
    );
    await flush();
    assertEquals(settled, true);
    assertEquals(a.state.continuity, "ready");
    assertEquals(a.state.clock, stop.clock);
  } finally {
    cancellation.abort();
    f.stop();
    await latest?.catch(() => {});
  }
});
