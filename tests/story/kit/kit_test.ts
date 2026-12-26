// SPDX-License-Identifier: LGPL-3.0-only
/** Self-tests of the story kit, including one proof that the fake host
 * speaks to the real `@otk/client` connection. */
import {
  assert,
  assertEquals,
  AssertionError,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  type ConnectionState,
  RequestFailure,
  SidecarConnection,
} from "@otk/client";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import {
  type ManualEnvironment,
  manualEnvironment,
} from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixture as stateDirectory } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { boundComposer, composer, composerClock } from "./composer.ts";
import { conversation, REVERT_CAPABILITIES } from "./conversation.ts";
import {
  FakeHost,
  hostFailure,
  network,
  sameRequest,
  watchAbort,
} from "./fake-host.ts";
import { Gate, GateClosed } from "./gate.ts";
import { step, story, StoryFailure } from "./story.ts";
import { attentionView } from "./attention-view.ts";
import { clientPage, manualPresence } from "./client-page.ts";
import { coreWorkspace } from "./core-workspace.ts";
import { workspace } from "./workspace.ts";
import { drain, eventually, outcome, until, WaitFailure } from "./waits.ts";

/** A real client connection wired to the fake host and a manual environment. */
function client(host: FakeHost, environment: ManualEnvironment) {
  const statuses: ConnectionState[] = [];
  const frames: ServerFrame[] = [];
  const connection = new SidecarConnection(host.base, {
    status: (state) => void statuses.push(state),
    frame: (frame) => void frames.push(frame),
  }, { ...host.boundaries(), environment });
  return { connection, statuses, frames };
}
type Client = ReturnType<typeof client>;

/** Observe a promise's outcome without leaving a rejection unhandled. */
function track<T>(promise: Promise<T>) {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: T } = {
    state: "pending",
  };
  promise.then(
    (value) => Object.assign(seen, { state: "resolved", value }),
    () => void (seen.state = "rejected"),
  );
  return seen;
}

function fixture() {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const app = client(host, environment);
  return { environment, host, app };
}

async function connect(host: FakeHost, app: Client): Promise<void> {
  void app.connection.connect();
  await until(
    () => app.statuses.at(-1) === "connected" && host.connected,
    "a welcomed connection",
    { observe: () => app.statuses, abort: () => host.violation() },
  );
}

const permissions = (connection: SidecarConnection, sessionID: string) =>
  connection.rpc.call("permission.list", { sessionID });

Deno.test("real client: handshake, RPC, subscription, disconnect and reconnect", async () => {
  const { environment, host, app } = fixture();
  host.on("permission.list", { reply: { result: [] } }).allowSubscriptions(
    "s1",
  );
  await story("fake host against the real client", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step("connect: session read, hello, welcome", async () => {
      await connect(host, app);
      assertEquals(host.callsTo("session").length, 1);
      assertEquals(host.connections[0].hello?.protocol, PROTOCOL_VERSION);
      assert(app.connection.connected);
    }),
    step("one RPC round trip", async () => {
      const result = await permissions(app.connection, "s1");
      assertEquals(result, []);
      const [call] = host.callsTo("permission.list");
      assertEquals(call.params, { sessionID: "s1" });
      assertEquals(call.status, "replied");
      assertEquals(call.ref?.clientID, app.connection.requests.clientID);
    }),
    step("one subscription receives a published frame", async () => {
      app.connection.subscribe("s1", true);
      assertEquals(host.openSubscriptions().map((sub) => sub.state), [
        "active",
      ]);
      host.publish("s1", { t: "sessions.changed", directory: "/story" });
      await until(
        () => app.frames.some((frame) => frame.t === "sessions.changed"),
        "the published frame at the client sink",
      );
    }),
    step("disconnect closes the socket and its subscription", async () => {
      host.disconnect();
      await until(
        () =>
          app.statuses.at(-1) === "reconnecting" || !app.connection.connected,
        "the client to notice the loss",
        { observe: () => app.statuses },
      );
      assertEquals(host.openSubscriptions(), []);
      assertEquals(host.connected, undefined);
    }),
    step("reconnect after the retry delay resubscribes", async () => {
      await until(
        () => host.connected === 2 && app.statuses.at(-1) === "connected",
        "a second welcomed connection",
        {
          observe: () => ({
            statuses: app.statuses,
            sockets: host.connections,
          }),
          advance: { environment, stepMs: 500, maxMs: 60_000 },
          abort: () => host.violation(),
        },
      );
      assertEquals(host.callsTo("session").length, 2);
      assertEquals(
        host.openSubscriptions().map((sub) => [sub.sessionID, sub.socket]),
        [["s1", 2]],
      );
      assertEquals(await permissions(app.connection, "s2"), []);
      assertEquals(host.callsTo("permission.list").at(-1)?.socket, 2);
    }),
  ]);
});

Deno.test("an unscripted call fails the story at its step", async () => {
  const { host, app } = fixture();
  const failure = await assertRejects(
    () =>
      story("unscripted", { host, cleanup: [() => app.connection.stop()] }, [
        step("connect", () => connect(host, app)),
        step("call an unscripted method", async () => {
          track(app.connection.rpc.call("question.list", { sessionID: "s1" }));
          await until(() => host.calls.length > 1, "the call at the host");
        }),
        step("never reached", () => {
          throw new Error("ran past the violation");
        }),
      ]),
    StoryFailure,
  );
  assertEquals(failure.step, "call an unscripted method");
  assert(failure.message.includes("unscripted ws call question.list"));
  assertEquals(host.callsTo("question.list")[0].status, "unscripted");
});

Deno.test("a step awaiting an unscripted call fails at once and is cleaned up", async () => {
  const { host, app } = fixture();
  const cleaned: string[] = [];
  const failure = await assertRejects(
    () =>
      story("awaited", {
        host,
        cleanup: [() => {
          app.connection.stop();
          cleaned.push("connection");
        }],
      }, [
        step("connect", () => connect(host, app)),
        step("await an unscripted method", async () => {
          await app.connection.rpc.call("question.list", { sessionID: "s1" });
        }),
      ]),
    StoryFailure,
    "host violation: unscripted ws call question.list",
  );
  assertEquals(failure.step, "await an unscripted method");
  assertEquals(failure.report.completed, ["connect"]);
  assertEquals(cleaned, ["connection"]);
});

Deno.test("every kind of host violation ends a waiting step", async () => {
  const ref = { clientID: "c", key: "k" };
  const kinds: [string, (host: FakeHost, socket: WebSocket) => void][] = [
    ["unparseable client frame", (_, socket) => socket.send("{")],
    ["unscripted frame", (_, socket) => socket.send('{"t":"unknown"}')],
    [
      "unscripted subscription to s1",
      (_, socket) => socket.send('{"t":"subscribe","sessionID":"s1"}'),
    ],
    [
      "unscripted ws call absent",
      (_, socket) =>
        socket.send(JSON.stringify({ t: "request", method: "absent", ref })),
    ],
    ["sent on a closed socket", (host, socket) => {
      host.disconnect();
      socket.send('{"t":"pong"}');
    }],
    ["request-events for unknown request", (host) => {
      track(host.fetcher(new URL("request-events", host.api), {
        method: "POST",
        body: JSON.stringify({ ref, after: 0 }),
      }));
    }],
  ];
  for (const [violation, violate] of kinds) {
    const host = new FakeHost();
    const socket = host.socket(host.api);
    await until(() => socket.readyState === 1, "the open socket");
    const failure = await assertRejects(
      () =>
        story(violation, { host }, [
          step("waits", () => {
            violate(host, socket);
            return new Promise<void>(() => {});
          }),
        ]),
      StoryFailure,
      violation,
    );
    assertEquals(failure.report.violations.length, 1);
  }
});

Deno.test("a request is named by its client and its key", () => {
  const ref = { clientID: "a", key: "k" };
  assert(sameRequest(ref, { ...ref }));
  assert(!sameRequest(ref, { ...ref, clientID: "b" }));
  assert(!sameRequest(ref, { ...ref, key: "other" }));
  assert(!sameRequest(undefined, ref));
  assert(!sameRequest(undefined, undefined));
});

/** Read a request's events over HTTP, as the client does. */
const readEvents = (
  host: FakeHost,
  ref: { clientID: string; key: string },
  signal?: AbortSignal,
) =>
  host.fetcher(new URL("request-events", host.api), {
    method: "POST",
    body: JSON.stringify({ ref, after: 0 }),
    signal,
  });
const submit = (
  host: FakeHost,
  path: string,
  ref: { clientID: string; key: string },
) =>
  host.fetcher(new URL(path, host.api), {
    method: "POST",
    body: JSON.stringify({ ref }),
  });

Deno.test("two clients using the same key each replay their own result", async () => {
  const host = new FakeHost();
  const refs = ["a", "b"].map((clientID) => ({ clientID, key: "k" }));
  host.on("who", { reply: (call) => ({ result: call.ref!.clientID }) });
  for (const ref of refs) await submit(host, "who", ref);
  for (const ref of refs) {
    const event = await (await readEvents(host, ref)).json();
    assertEquals(event.ref, ref);
    assertEquals(event.outcome, { ok: true, result: ref.clientID });
  }

  const socket = host.socket(host.api);
  await until(() => socket.readyState === 1, "the open socket");
  socket.send('{"t":"hello"}');
  for (const ref of refs) {
    socket.send(JSON.stringify({ t: "request", method: "who", ref }));
  }
  // The second round repeats a request the same client already resumed.
  for (const ref of [...refs, ...refs]) {
    socket.send(
      JSON.stringify({ t: "request.resume", items: [{ ref, after: 1 }] }),
    );
    const frame = host.deliveries.at(-1)!.frame;
    assert(frame.t === "request.result");
    assertEquals(frame.ref, ref);
    assertEquals(frame.outcome, { ok: true, result: ref.clientID });
  }
  assertEquals(host.violations, []);
});

Deno.test("an abort after the events were read leaves the call replied; an abandoned read still ends by abort", async () => {
  const host = new FakeHost();
  const ref = { clientID: "a", key: "read" };
  host.on("done", { reply: { result: 1 } });
  await submit(host, "done", ref);
  const finished = new AbortController();
  await readEvents(host, ref, finished.signal);
  finished.abort();
  assertEquals(host.callsTo("done")[0].status, "replied");

  const gate = host.hold("never");
  const lost = { clientID: "a", key: "lost" };
  await submit(host, "never", lost);
  const waiting = new AbortController();
  const read = track(readEvents(host, lost, waiting.signal));
  gate.close();
  await drain();
  assertEquals(host.callsTo("never")[0].status, "abandoned");
  assertEquals(read.state, "pending");
  waiting.abort();
  await drain();
  assertEquals(read.state, "rejected");
  assertEquals(host.callsTo("never")[0].status, "aborted");
});

Deno.test("an abort watch reports an abort only until it is released", async () => {
  const seen: string[] = [];
  const watch = (name: string, signal?: AbortSignal) =>
    watchAbort(signal, () => void seen.push(name));
  const controller = new AbortController();
  const released = watch("released", controller.signal);
  const live = watch("live", controller.signal);
  released.release();
  controller.abort(new Error("left"));
  await assertRejects(() => live.aborted, Error, "left");
  await assertRejects(
    () => watch("already", controller.signal).aborted,
    Error,
    "left",
  );
  watch("no signal").release();
  assertEquals(seen, ["live", "already"]);
});

Deno.test("a held connection that ends tells the client, unless it already left", async () => {
  const { environment, host, app } = fixture();
  const gate = host.holdNextConnection();
  await story("ended connection", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step("the held connection ends", async () => {
      void app.connection.connect();
      await until(() => gate.started, "the held connection");
      gate.close();
      await until(
        () => app.statuses.at(-1) === "reconnecting",
        "the client to notice, with no time passing",
        { observe: () => app.statuses },
      );
      assertEquals(environment.now(), 1_000);
      assertEquals(host.connections[0].state, "closed");
    }),
  ]);
  const left = new FakeHost();
  const abandoned = left.holdNextConnection();
  const socket = left.socket(left.api);
  const closes: string[] = [];
  socket.onclose = () => closes.push("close");
  socket.close();
  abandoned.close();
  await drain();
  assertEquals(closes, []);
});

Deno.test("a held reply lets other work run", async () => {
  const { host, app } = fixture();
  const gate = host.hold("permission.list", {
    match: (params) => (params as { sessionID: string }).sessionID === "held",
    reply: { result: ["held"] },
  });
  host.on("permission.list", { reply: { result: [] } });
  await story("held reply", { host, cleanup: [() => app.connection.stop()] }, [
    step("connect", () => connect(host, app)),
    step("the held call reaches the gate", async () => {
      const held = track(permissions(app.connection, "held"));
      await until(() => gate.started, "the held call at its gate");
      assertEquals(await permissions(app.connection, "free"), []);
      assertEquals(held.state, "pending");
      assertEquals(host.pending().map((call) => call.status), ["held"]);
      gate.release();
      await until(() => held.state === "resolved", "the released reply", {
        observe: () => held,
      });
      assertEquals(held.value as unknown, ["held"]);
      assertEquals(gate.state, "released");
    }),
  ]);
});

Deno.test("out-of-order and stale delivery are observable", async () => {
  const { host, app } = fixture();
  const holds = Object.fromEntries(
    ["first", "second"].map((id) => [
      id,
      host.hold("permission.list", {
        match: (params) => (params as { sessionID: string }).sessionID === id,
        reply: { result: [id] },
      }),
    ]),
  );
  const settled: string[] = [];
  await story("out of order", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step("connect", () => connect(host, app)),
    step("two held calls", async () => {
      for (const id of ["first", "second"]) {
        permissions(app.connection, id).then(() => settled.push(id));
      }
      await until(
        () => holds.first.started && holds.second.started,
        "both calls held",
      );
    }),
    step("release the second first", async () => {
      holds.second.release();
      holds.first.release();
      await until(() => settled.length === 2, "both replies", {
        observe: () => settled,
      });
      assertEquals(settled, ["second", "first"]);
      const results = host.deliveries.filter((item) =>
        item.frame.t === "request.result"
      ).map((item) => host.calls.find((call) => call.order === item.call)!);
      assertEquals(
        results.map((call) => (call.params as { sessionID: string }).sessionID),
        ["second", "first"],
      );
    }),
    step("a stale repeat is recorded and harmless", async () => {
      const [first] = host.callsTo("permission.list");
      host.redeliver(first);
      assertEquals(first.deliveries, 2);
      host.on("permission.list", { reply: { result: [] } });
      assertEquals(await permissions(app.connection, "after"), []);
      assertEquals(settled, ["second", "first"]);
    }),
  ]);
});

Deno.test("a failing step reports its label, pending calls and open subscriptions", async () => {
  const { host, app } = fixture();
  host.hold("permission.list");
  host.allowSubscriptions("s1");
  const failure = await assertRejects(
    () =>
      story("report", { host, cleanup: [() => app.connection.stop()] }, [
        step("connect", () => connect(host, app)),
        step("hold and subscribe", async () => {
          track(permissions(app.connection, "s1"));
          app.connection.subscribe("s1", true);
          await until(() => host.pending().length === 1, "the held call");
        }),
        step("inspect", () => {
          throw new Error("deliberate failure");
        }),
      ]),
    StoryFailure,
  );
  assertEquals(failure.step, "inspect");
  assertEquals(failure.report.completed, ["connect", "hold and subscribe"]);
  const text = failure.message;
  assert(text.includes('failed at step "inspect": deliberate failure'), text);
  assert(text.includes("completed steps: connect > hold and subscribe"), text);
  assert(/pending calls: #\d+ ws permission.list .*\(held\)/.test(text), text);
  assert(text.includes("open subscriptions: s1 on socket 1 (active)"), text);
  assert(text.includes("last accepted revisions:"), text);
});

Deno.test("a failing cleanup or report never hides the failed step, and a failing cleanup fails a passing story", async () => {
  const cleaned: string[] = [];
  const cleanup = [
    () => void cleaned.push("first"),
    () => {
      cleaned.push("second");
      throw new Error("broken cleanup");
    },
  ];
  const failure = await assertRejects(
    () =>
      story("step", {
        cleanup,
        revisions: () => {
          throw new Error("already closed");
        },
      }, [
        step("breaks", () => {
          throw new Error("the cause");
        }),
      ]),
    StoryFailure,
    "the cause",
  );
  assertEquals(failure.step, "breaks");
  assertEquals(failure.report.revisions, {
    client: "(unreadable: already closed)",
  });
  await assertRejects(
    () => story("cleanup", { cleanup }, [step("passes", () => {})]),
    AggregateError,
    'story "cleanup" failed to clean up',
  );
  assertEquals(cleaned, ["second", "first", "second", "first"]);
});

Deno.test("waits report what they awaited and move time only when told", async () => {
  const environment = manualEnvironment({ now: 5_000 });
  const failure = await assertRejects(
    () =>
      until(() => false, "the impossible", {
        observe: () => ({ phase: "idle" }),
        turns: 10,
      }),
    WaitFailure,
  );
  assertEquals(failure.awaited, "the impossible");
  assert(failure.message.includes('last observed: {"phase":"idle"}'));
  assertEquals(environment.now(), 5_000, "no advance unless told");

  let fired = false;
  environment.setTimeout(() => fired = true, 3_000);
  await until(() => fired, "the timer", {
    advance: { environment, stepMs: 1_000, maxMs: 10_000 },
  });
  assertEquals(environment.now(), 8_000);
  await assertRejects(
    () =>
      until(() => false, "a bounded advance", {
        advance: { environment, stepMs: 1_000, maxMs: 2_000 },
        turns: 1,
      }),
    WaitFailure,
    "2000 ms advanced",
  );
  await assertRejects(
    () => until(() => false, "an aborted wait", { abort: () => "host broke" }),
    WaitFailure,
    "host broke",
  );
});

Deno.test("an outcome is the work's own, and work that never ends fails", async () => {
  assertEquals(await outcome(Promise.resolve(1), "a value"), 1);
  await assertRejects(
    () => outcome(Promise.reject(new RangeError("no")), "a refusal"),
    RangeError,
  );
  await assertRejects(
    () => outcome(new Promise(() => {}), "nothing"),
    WaitFailure,
    "waited for nothing",
  );
});

Deno.test("eventually re-reads on reported changes and releases its subscription", async () => {
  const listeners = new Set<() => void>();
  const subscribe = (changed: () => void) => {
    listeners.add(changed);
    return () => listeners.delete(changed);
  };
  let phase = "started";
  const done = track(
    eventually(subscribe, () => phase === "done" && phase, "the end"),
  );
  for (const listener of listeners) listener();
  await Promise.resolve();
  assertEquals(done.state, "pending");
  phase = "done";
  for (const listener of listeners) listener();
  await until(() => done.state === "resolved", "the reported change");
  assertEquals([done.value, listeners.size], ["done", 0]);

  const failure = await assertRejects(
    () =>
      eventually(subscribe, () => false, "the impossible", {
        observe: () => ({ phase }),
        boundMs: 0,
      }),
    WaitFailure,
    "the impossible",
  );
  assertEquals([failure.observed, listeners.size], [{ phase: "done" }, 0]);
  await assertRejects(
    () =>
      eventually(subscribe, () => {
        throw new Error("broken read");
      }, "a broken read"),
    Error,
    "broken read",
  );
  assertEquals(listeners.size, 0);
});

Deno.test("eventually rejects when releasing or observing throws", async () => {
  const broken = (what: string) => () => {
    throw new Error(`broken ${what}`);
  };
  const released = track(
    eventually(() => broken("release"), () => true, "a reached state"),
  );
  await drain();
  assertEquals(released.state, "rejected");
  const observed = track(
    eventually(() => () => {}, () => false, "the impossible", {
      observe: broken("observe"),
      boundMs: 0,
    }),
  );
  // Queued after the wait's own bound, so the bound has fired by then.
  await new Promise((done) => setTimeout(done, 0));
  await drain();
  assertEquals(observed.state, "rejected");
  await assertRejects(
    () => eventually(() => broken("release"), () => true, "a reached state"),
    Error,
    "broken release",
  );
});

Deno.test("a client page connects, reaches its session, and is silent once closed", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const page = clientPage({ environment, host, history: manualHistory() });
  const { client } = page;
  const frames: string[] = [];
  const receive = client.session.transcripts.receive;
  client.session.transcripts.receive = (id, frame, accepted) => {
    frames.push(frame.t);
    receive(id, frame, accepted);
  };
  await page.start();
  await until(() => host.connected, "the page's connection", {
    abort: () => host.violation(),
  });
  assertEquals(client.sidecars.state.list[0].status, "connected");
  assertEquals(frames, ["welcome"], "accepted frames reach the session");
  page.close();
  page.close();
  assertEquals(host.connections.map(({ state }) => state), ["closed"]);
  environment.advance(60_000);
  await until(() => true, "nothing more");
  assertEquals(host.connections.length, 1, "a closed page never reconnects");
  assertEquals([page.reports, host.violations], [[], []]);
});

Deno.test("a stopped server answers nothing until it starts as a new process", async () => {
  const { environment, host, app } = fixture();
  await connect(host, app);
  const instance = () =>
    host.deliveries.flatMap(({ frame }) =>
      frame.t === "welcome"
        ? [[frame.sidecar.build, frame.sidecar.instance]]
        : []
    );
  const health = () => host.fetcher(new URL("health", host.api));

  host.stopServer();
  assertEquals(host.connected, undefined);
  await assertRejects(health, TypeError);
  environment.advance(1_000);
  await drain();
  assertEquals(host.connections.length, 1, "no socket without a session read");

  host.startServer("next");
  assertEquals((await (await health()).json()).build, "next");
  assertEquals(host.healthChecks, 2);
  host.loseNext("health");
  await assertRejects(health, TypeError);
  assert((await health()).ok, "only one request is lost");
  environment.advance(2_000);
  await until(() => host.connected, "the new process");
  assertEquals(instance(), [["story", "story-1"], ["next", "story-2"]]);
  app.connection.stop();
  assertEquals(host.violations, []);
});

Deno.test("a host that asks for a sign-in opens no socket before it", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now, authType: "password" });
  const app = client(host, environment);
  host.setSignedIn(false);
  await app.connection.connect();
  assertEquals(app.statuses.at(-1), "login required");
  assertEquals(host.connections, []);
  host.setSignedIn(true);
  await connect(host, app);
  app.connection.stop();
});

Deno.test("a confirming host leaves the view to the story", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({
    now: environment.now,
    viewAcknowledgements: true,
  });
  const app = client(host, environment);
  void app.connection.connect();
  await until(() => host.connected, "a welcomed socket");
  const server = workspace(host, { directory: "/p", sessions: [], tasks: {} });
  server.baseline();
  await drain();
  assertEquals(app.statuses.at(-1), "connecting");
  host.push({ t: "view.ready", epoch: app.connection.viewEpoch });
  assertEquals(app.statuses.at(-1), "connected");
  app.connection.stop();
});

Deno.test("a page reaches each server at its own address, and each can fail the story", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const other = new FakeHost({ now: environment.now, base: "http://b.test" });
  const both = network(host, other);
  await both.fetcher(new URL("health", other.api));
  assertEquals([host.healthChecks, other.healthChecks], [0, 1]);
  assertThrows(
    () => both.socket(new URL("ws://c.test/api/ws")),
    Error,
    "c.test",
  );
  const failure = await assertRejects(
    () =>
      story("two servers", { host, others: [other] }, [
        step("ask the second", async () => {
          await other.fetcher(new URL("unknown", other.api)).catch(() => {});
          await new Promise(() => {});
        }),
      ]),
    StoryFailure,
  );
  assertEquals(failure.report.violations.length, 1);
});

Deno.test("a composer writes, sends and reports what the browser holds", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: "tstv1-a" }, { id: "tstv1-b" }],
    tasks: { task: ["tstv1-a", "tstv1-b"] },
  });
  const page = clientPage({ environment, host, history: manualHistory() });
  const [a, b] = ["tstv1-a", "tstv1-b"].map((sessionID) =>
    composer(() => page, { sidecarId: "local", sessionID })
  );
  await page.start();
  await until(() => host.connected, "the page's socket");
  server.baseline();
  page.client.navigation.requestOpen({
    sidecarId: "local",
    sessionID: "tstv1-a",
  });
  await until(
    () =>
      page.client.session.state.continuity === "ready" &&
      page.client.session.state.selection,
    "the session",
  );
  const id = a.write("one");
  assertEquals(a.write("two"), id);
  assertEquals(a.held(), [{ id, phase: "draft", text: "two" }]);
  assertEquals(b.held(), []);
  assertThrows(() => b.send(), Error, "not on screen");
  const reply = host.hold("session.outbox.enqueue");
  void a.send();
  await until(() => reply.started, "the prompt");
  assertEquals(a.held(), [{ id, phase: "sending", text: "two" }]);
  assertEquals(page.reloads, 0);
  await page.client.reload.run();
  assertEquals(page.reloads, 1);
  page.close();
});

Deno.test("gates expose their transitions", async () => {
  const gate = new Gate<number>("g");
  const seen: string[] = [];
  gate.observe((state) => seen.push(state));
  assertEquals([gate.state, gate.started], ["idle", false]);
  const waiting = gate.wait();
  assertEquals([gate.state, gate.started, gate.waiters], ["started", true, 1]);
  gate.release(7);
  assertEquals(await waiting, 7);
  assertThrows(() => gate.fail(new Error("late")), Error, "cannot become");
  assertEquals(seen, ["started", "released"]);

  const failed = new Gate("f");
  const failing = failed.wait();
  failed.fail(new Error("no"));
  await assertRejects(() => failing, Error, "no");
  assertEquals(failed.state, "failed");

  const closed = new Gate("c");
  const abandoned = closed.wait();
  closed.close();
  await assertRejects(() => abandoned, GateClosed);
  assertEquals(closed.state, "closed");
});

Deno.test("a request made while disconnected is asked for and sent once connected", async () => {
  const { environment, host, app } = fixture();
  host.on("permission.list", { reply: { result: [] } });
  await connect(host, app);
  host.disconnect();
  const asked = permissions(app.connection, "s1");
  await until(() => true, "nothing more");
  assertEquals(host.callsTo("permission.list"), []);
  await until(() => host.connected === 2, "the second connection", {
    advance: { environment, stepMs: 500, maxMs: 60_000 },
    abort: () => host.violation(),
  });
  assertEquals(await asked, []);
  assertEquals(host.callsTo("permission.list").length, 1);
  assertEquals(host.violations, []);
  app.connection.stop();
});

Deno.test("a fallback answers only what no script takes", async () => {
  const { host, app } = fixture();
  host.otherwise("permission.list", { reply: { error: hostFailure() } });
  host.on("permission.list", { times: 1, reply: { result: [] } });
  await connect(host, app);
  assertEquals(await permissions(app.connection, "s1"), []);
  await assertRejects(() => permissions(app.connection, "s1"));
  app.connection.stop();
});

Deno.test("a reply may be decided later, and every handled frame is heard", async () => {
  const { host, app } = fixture();
  const decided = Promise.withResolvers<{ result: unknown }>();
  const heard: string[] = [];
  const release = host.observeFrames((socket, frame) => {
    // The host has already answered the hello it reports.
    heard.push(`${socket} ${frame.t} ${host.connected ?? "unwelcomed"}`);
  });
  host.on("permission.list", { reply: () => decided.promise });
  await story("a late decision", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step("connect", () => connect(host, app)),
    step("the call waits for its reply", async () => {
      const asked = track(permissions(app.connection, "s1"));
      await drain();
      assertEquals(asked.state, "pending");
      assertEquals(host.callsTo("permission.list")[0].status, "held");
      decided.resolve({ result: [] });
      await until(() => asked.state === "resolved", "the reply");
      assertEquals(asked.value, []);
      assertEquals(host.callsTo("permission.list")[0].status, "replied");
    }),
    step("frames are heard until released", async () => {
      assertEquals(heard[0], "1 hello 1");
      release();
      const before = heard.length;
      await permissions(app.connection, "s1");
      assertEquals(heard.length, before);
    }),
  ]);
});

Deno.test("presence reports every move until released", () => {
  const presence = manualPresence();
  const moves: boolean[] = [];
  const release = presence.observe(() => moves.push(presence.away));
  assertEquals(presence.away, false);
  presence.leave();
  presence.comeBack();
  release();
  presence.leave();
  assertEquals(moves, [true, false]);
  assertEquals(presence.away, true);
});

test("a core workspace derives, publishes and keeps what the page shows", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const project = { sidecarId: "local", directory: "/project" };
  const core = await coreWorkspace(host, {
    root: await stateDirectory(),
    directory: project.directory,
    sessions: [{ id: "tstv1-a" }],
    tasks: { A: ["tstv1-a"] },
  });
  const page = clientPage({ environment, host, history: manualHistory() });
  const view = attentionView(page, project);
  const connected = async (socket: number) => {
    await until(() => host.connected === socket, `socket ${socket}`, {
      abort: () => host.violation(),
    });
    await core.idle();
  };
  const finished = "finished | finished | no helpers | 1";
  await story("a core workspace behind one page", {
    host,
    cleanup: [() => core.stop(), () => {
      view.stop();
      page.close();
    }],
  }, [
    step("native facts reach the page as core's verdict", async () => {
      await page.start();
      await connected(1);
      assertEquals(view.told(core.taskID("A")), "none | none | no helpers | 0");
      core.native("tstv1-a", {
        terminal: 10,
        runID: "run",
        outcome: "failed",
        terminalOrigin: "live",
      });
      await core.idle();
      assertEquals(
        view.told(core.taskID("A")),
        "blocked | blocked | no helpers | 1",
      );
      core.native("tstv1-a", {
        terminal: 20,
        runID: "next",
        outcome: "succeeded",
        terminalOrigin: "live",
      });
      await core.idle();
      assertEquals(view.told(core.taskID("A")), finished);
    }),
    step("a restart keeps the tasks and the facts", async () => {
      const task = core.taskID("A");
      host.disconnect();
      await until(
        () => page.client.sidecars.state.list[0].status === "reconnecting",
        "the client to notice the loss",
      );
      await core.restart();
      host.replaceInstance();
      environment.advance(1_000);
      await connected(2);
      assertEquals(core.taskID("A"), task);
      assertEquals(view.told(task), finished);
    }),
    step("a name it does not have is refused", () => {
      assertThrows(() => core.taskID("B"), Error, "no task B");
      assertThrows(() => core.native("b", {}), Error, "no session b");
    }),
  ]);
});

Deno.test("a workspace answers from its state and publishes only when told", async () => {
  const project = { sidecarId: "local", directory: "/project" };
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: project.directory,
    sessions: [{ id: "tstv1-root" }, {
      id: "tstv1-child",
      parentID: "tstv1-root",
    }],
    tasks: { One: ["tstv1-root"], Two: [] },
    opened: ["tstv1-child", "tstv1-root"],
  });
  assertEquals(server.opened(), ["tstv1-child", "tstv1-root"]);
  const page = clientPage({ environment, host, history: manualHistory() });
  const { resources } = page.client;
  const inbox = resources.inbox(project.sidecarId);
  const opened = () => [...inbox.openedMarks().keys()].sort();
  const names = () => inbox.state.inbox.tasks.map(({ id }) => id);
  await story("a workspace's publications", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("the baseline", async () => {
      await page.start();
      await until(() => host.connected, "the page's connection");
      server.baseline();
      assertEquals(names(), ["One", "Two"]);
      assertEquals(opened(), ["tstv1-child", "tstv1-root"]);
      assertEquals(
        resources.entry("local", "tstv1-child")?.hierarchy?.taskID,
        "One",
      );
    }),
    step("a write is unpublished until told, then sent once", () => {
      server.setOpened("tstv1-child", false);
      server.create({ id: "tstv1-new" }, "Two");
      assertEquals(opened(), ["tstv1-child", "tstv1-root"]);
      server.publish();
      assertEquals(opened(), ["tstv1-root"]);
      assertEquals(
        resources.entry("local", "tstv1-new")?.hierarchy?.taskID,
        "Two",
      );
      const sent = host.deliveries.length;
      server.publish();
      assertEquals(host.deliveries.length, sent, "nothing changed since");
    }),
    step("a task write's receipt carries its facts", async () => {
      host.on("tasks.close", { reply: server.replies.closeTask });
      await resources.taskActions(project).close("One");
      assertEquals(
        inbox.state.inbox.tasks.find(({ id }) => id === "One")?.closed,
        true,
      );
      assertEquals(server.opened(), []);
      // Publishing the same write afterwards is accepted, not a gap.
      server.publish();
      assertEquals(opened(), []);
    }),
  ]);
});

Deno.test("a failed or rejected reply reaches the client as a failure", async () => {
  const { host, app } = fixture();
  const gate = host.hold("permission.list", {
    match: (params) => (params as { sessionID: string }).sessionID === "a",
  });
  host.on("permission.list", {
    match: (params) => (params as { sessionID: string }).sessionID === "b",
    reply: { rejected: hostFailure("refused") },
  });
  await story("failures", { host, cleanup: [() => app.connection.stop()] }, [
    step("connect", () => connect(host, app)),
    step("fail the held call and reject the other", async () => {
      const a = track(permissions(app.connection, "a"));
      const b = track(permissions(app.connection, "b"));
      await until(() => gate.started, "the held call");
      gate.fail(new Error("upstream"));
      await until(
        () => a.state === "rejected" && b.state === "rejected",
        "both failures at the client",
        { observe: () => ({ a, b }) },
      );
      assertEquals(
        host.callsTo("permission.list").map((call) => call.status),
        ["replied", "rejected"],
      );
    }),
  ]);
});

Deno.test("waits refuse budgets that never run out and keep zero as one check", async () => {
  const environment = manualEnvironment();
  const bounded = { environment, stepMs: 1, maxMs: 1 };
  for (const turns of [NaN, Infinity, -1]) {
    await assertRejects(() => drain(turns), RangeError, "turns");
    await assertRejects(
      () => until(() => true, "bad turns", { turns }),
      RangeError,
      "turns",
    );
    await assertRejects(
      () =>
        until(() => true, "a bad limit", {
          advance: { ...bounded, maxMs: turns },
        }),
      RangeError,
      "advance.maxMs",
    );
  }
  for (const stepMs of [0, NaN, Infinity, -1]) {
    await assertRejects(
      () =>
        until(() => true, "a bad step", { advance: { ...bounded, stepMs } }),
      RangeError,
      "advance.stepMs",
    );
  }
  await drain(0);
  const zero = { turns: 0, advance: { ...bounded, maxMs: 0 } };
  let checks = 0;
  assertEquals(await until(() => ++checks, "an immediate check", zero), 1);
  await assertRejects(
    () => until(() => false, "an immediate failure", zero),
    WaitFailure,
    "0 ms advanced",
  );
  assertEquals(environment.now(), 0);
});

Deno.test("a conversation reverts, saves and settles copies as the server does", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({
    now: environment.now,
    capabilities: REVERT_CAPABILITIES,
  });
  const talk = conversation(host, { sessionID: "s", directory: "/project" });
  talk.exchange("a", "one", "one reply");
  talk.exchange("b", "two", "two reply");
  const app = client(host, environment);
  const { rpc } = app.connection;
  const profile = crypto.randomUUID();
  const copy = (id: string) => ({ profile, id });
  const begin = (id: string, restoredIDs?: string[]) =>
    rpc.call("savedBranches.begin", {
      ...copy(id),
      sessionID: "s",
      boundary: "b",
      created: 1,
      restoredIDs,
    });
  const capture = (id: string) =>
    rpc.call("savedBranches.capture", {
      ...copy(id),
      sessionID: "s",
      drafts: 0,
    });
  const refused = async (work: Promise<unknown>, code = "stale") => {
    const failure = await assertRejects(
      () => outcome(work, "the refusal"),
      RequestFailure,
    );
    assertEquals(failure.failure.code, code);
  };
  await assertRejects(
    () => refused(new Promise(() => {})),
    AssertionError,
  );

  await story("a conversation", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step("connect", () => connect(host, app)),
    step("no copy without a staged revert", () => refused(begin("early"))),
    step("a staged revert hides its messages and can be copied", async () => {
      talk.stage("b");
      assertEquals(talk.shown(), ["a", "a-reply"]);
      assertEquals(talk.revert?.messageIDs, ["b", "b-reply"]);
      await outcome(begin("first"), "the capture to begin");
      assertEquals(talk.copies(), [], "not published before its capture");
      await outcome(capture("first"), "the capture");
      assertEquals(talk.copies().map(({ ids }) => ids), [["b", "b-reply"]]);
      await refused(rpc.call("savedBranches.settle", copy("first")));
      await refused(begin("restored", ["b", "b-reply"]));
    }),
    step("a commit drops them and settles the copy as replaced", async () => {
      const staged = talk.boundary();
      talk.commit(7);
      assertEquals(staged === null, false);
      assertEquals(talk.boundary(), null);
      assertEquals(talk.shown(), ["a", "a-reply"]);
      await outcome(
        rpc.call("savedBranches.settle", copy("first")),
        "the settlement",
      );
      assertEquals(
        talk.copies().map(({ pending, committedAt }) => [pending, committedAt]),
        [[false, 7]],
      );
    }),
    step("a deleted copy is gone", async () => {
      await outcome(rpc.call("savedBranches.delete", copy("first")), "Delete");
      assertEquals(talk.copies(), []);
    }),
  ]);
});

Deno.test("boundComposer drives createComposerAction on a manual clock and observes workspace.setRunning", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const target = { sidecarId: "local", sessionID: "tstv1-bound" };
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });
  host.on("session.outbox.enqueue", {
    reply: (call) => ({
      result: {
        messageID: (call.params as { messageID: string }).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  const page = clientPage({ environment, host, history: manualHistory() });
  const box = boundComposer(() => page, target, {
    clock: composerClock(environment),
  });
  await story("boundComposer and setRunning", {
    host,
    cleanup: [() => page.close()],
  }, [
    step(
      "connect, open, toggle running, and send via manual Enter delay",
      async () => {
        await page.start();
        await until(() => host.connected === 1, "welcomed socket");
        server.baseline();
        assert(page.client.navigation.requestOpen(target));
        await until(
          () =>
            page.client.session.state.selection?.sessionID ===
              target.sessionID &&
            page.client.session.state.continuity === "ready" &&
            !page.client.session.state.loading,
          "session ready",
        );
        server.setRunning(target.sessionID, true);
        server.publish();
        await until(
          () => box.action.state.mode === "stop",
          "running Stop mode",
        );
        server.setRunning(target.sessionID, false);
        server.publish();
        await until(() => box.action.state.mode === "send", "idle Send mode");
        const id = box.write("hello via boundComposer");
        assert(id.length > 0);
        const work = box.send("enter");
        environment.advance(250);
        await outcome(work, "enter send");
        await until(
          () => host.callsTo("session.outbox.enqueue").length === 1,
          "enqueued",
        );
        assertEquals(box.text(), "");
        assertEquals(box.write(""), "");
      },
    ),
  ]);
});

test("a core workspace accepts the first index.applied and sends later index patches", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const project = { sidecarId: "local", directory: "/project" };
  const core = await coreWorkspace(host, {
    root: await stateDirectory(),
    directory: project.directory,
    sessions: [{ id: "tstv1-a" }],
    tasks: { A: ["tstv1-a"] },
  });
  const app = client(host, environment);
  app.connection.view({ directory: project.directory, crumbs: [], rows: [] });
  const patches = () =>
    app.frames.filter((
      frame,
    ): frame is Extract<ServerFrame, { t: "index.patch" }> =>
      frame.t === "index.patch"
    );
  await story("initial index acknowledgement", {
    host,
    cleanup: [() => core.stop(), () => app.connection.stop()],
  }, [
    step("connect and acknowledge the first index snapshot", async () => {
      await connect(host, app);
      await core.idle();
      assert(
        app.frames.some(({ t }) => t === "index.snapshot"),
        "initial index snapshot arrives",
      );
      assertEquals(host.accepted.index, { epoch: 1, rev: 0 });
    }),
    step("a later metadata change arrives as an index patch", async () => {
      core.native("tstv1-a", { work: { fresh: true, keys: ["run-1"] } });
      await core.idle();
      assert(
        patches().length > 0,
        "later index.patch arrives without a view change",
      );
      const last = patches().at(-1)!;
      assertEquals(host.accepted.index, { epoch: 1, rev: last.rev });
    }),
  ]);
});

Deno.test("stopping a server closes connecting sockets and opens none while down", async () => {
  const { environment, host, app } = fixture();
  const held = host.holdNextConnection();
  await story("stopServer with a connecting socket", {
    host,
    cleanup: [() => app.connection.stop()],
  }, [
    step(
      "stopServer closes a socket waiting on holdNextConnection",
      async () => {
        void app.connection.connect();
        await until(() => held.started, "the connecting socket");
        assertEquals(host.connections[0].state, "connecting");
        host.stopServer();
        assertEquals(host.connections[0].state, "closed");
        assertEquals(host.connected, undefined);
        await until(
          () => app.statuses.at(-1) === "reconnecting",
          "the client to notice the stopped server",
          { observe: () => app.statuses },
        );
        held.release();
        await drain();
        assertEquals(host.connections[0].state, "closed");
        assertEquals(host.connected, undefined);
      },
    ),
    step("no socket opens while the server is down", async () => {
      const whileDown = host.socket(host.api);
      const events: string[] = [];
      whileDown.onopen = () => events.push("open");
      whileDown.onclose = () => events.push("close");
      await drain();
      assertEquals(events, ["close"]);
      assertEquals(host.connections[1].state, "closed");
      assertEquals(host.connected, undefined);

      const heldDown = host.holdNextConnection();
      const gated = host.socket(host.api);
      const gatedEvents: string[] = [];
      gated.onopen = () => gatedEvents.push("open");
      gated.onclose = () => gatedEvents.push("close");
      heldDown.release();
      await drain();
      assertEquals(gatedEvents, ["close"]);
      assertEquals(host.connections[2].state, "closed");
    }),
    step("connections work again after startServer", async () => {
      host.startServer();
      await until(() => host.connected !== undefined, "the restarted server", {
        advance: { environment, stepMs: 500, maxMs: 60_000 },
        observe: () => ({
          statuses: app.statuses,
          connections: host.connections,
        }),
        abort: () => host.violation(),
      });
      assertEquals(app.statuses.at(-1), "connected");
    }),
  ]);
});
