// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assert, assertEquals } from "@std/assert";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequestPolicy,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";
import {
  orderedReconnectSubscriptions,
  reachedContinuity,
  shouldDropStaleEpochFrame,
  shouldWakeReconnect,
  SidecarConnection,
} from "../connection.ts";
import { createReload, ReloadRefused } from "../reload.ts";
import type { ServerContinuity } from "../server-continuity.ts";

Deno.test("target capability and readiness survive a sibling reconnect", async () => {
  let send!: (value: unknown) => void;
  let open!: () => void;
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, {
    fetcher: bootstrapFetch(),
    socket() {
      const socket = {
        close() {},
        send() {},
        readyState: WebSocket.OPEN,
      } as unknown as WebSocket;
      open = () => socket.onopen!(new Event("open"));
      send = (value) =>
        socket.onmessage!(
          new MessageEvent("message", {
            data: JSON.stringify(value),
          }),
        );
      return socket;
    },
  });
  const supports = connection.supports.bind(connection) as (
    capability: "prompt" | "sessionActions",
    instance: string,
  ) => boolean;
  try {
    await connection.connect();
    open();
    send({
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      messages: fixtureMessagePolicy,
      requests: fixtureRequests(),
      sidecar: {
        build: "test",
        instance: "boot",
        version: "test",
        harness: {
          kind: "test",
          version: "1",
          url: "",
          capabilities: ["prompt"],
        },
      },
      roster: {
        default: "a",
        instances: [
          {
            id: "a",
            kind: "test",
            version: "1",
            label: "A",
            status: "connected",
            capabilities: ["prompt"],
          },
          {
            id: "b",
            kind: "test",
            version: "1",
            label: "B",
            status: "connected",
            capabilities: ["sessionActions"],
          },
        ],
      },
    });
    assert(supports("prompt", "a"));
    assert(!supports("prompt", "b"));
    assert(supports("sessionActions", "b"));
    assert(!supports("prompt", "unknown"));
    assert(connection.harnessReady("b"));
    const reads = { a: 0, b: 0 };
    const lookup = (id: string) => ({ owner: id });
    const inventory = (id: "a" | "b") =>
      connection.attention.readPermissions(
        id,
        lookup,
        () => {
          reads[id]++;
          return Promise.resolve([{
            id,
            sessionID: id,
            kind: "read",
            title: "Read",
            patterns: [],
            alwaysPatterns: [],
            options: standardPermissionOptions,
            detail: { kind: "generic", summary: "Read" },
            time: 1,
          }]);
        },
        fixtureMessagePolicy,
      );
    await inventory("a");
    await inventory("b");
    send({
      t: "harness",
      state: "connected",
      target: {
        id: "b",
        kind: "test",
        version: "1",
        label: "B",
        status: "reconnecting",
        capabilities: ["sessionActions"],
      },
    });
    assert(supports("prompt", "a"));
    assert(supports("sessionActions", "b"), "support is not readiness");
    assert(connection.harnessReady("a"));
    assert(!connection.harnessReady("b"));
    await inventory("a");
    await inventory("b");
    assertEquals(reads, { a: 1, b: 2 });
  } finally {
    connection.stop();
  }
});

Deno.test("one grace timer across refused socket attempts, with welcome and Reload owned by the connection", async () => {
  for (const local of [true, false]) {
    const clock = new ManualClock();
    using _timers = clock.install();
    const states: ServerContinuity[] = [];
    let socket: {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      readyState: number;
      close(): void;
      send(): void;
    };
    const bootstrap = bootstrapFetch();
    let reachable = false, reloads = 0;
    const connection = new SidecarConnection("http://example.test", {
      status() {},
      continuity: (value) => states.push(value),
      frame() {},
    }, {
      page: local ? { build: "a" } : undefined,
      policy: fixtureRequestPolicy,
      fetcher: (url, init) =>
        String(url).endsWith("/health")
          ? Promise.resolve(
            new Response(null, { status: reachable ? 200 : 503 }),
          )
          : bootstrap(url, init),
      socket() {
        socket = { close() {}, send() {}, readyState: WebSocket.OPEN };
        return socket as unknown as WebSocket;
      },
      reload: () => {
        reloads++;
        return Promise.reject(new ReloadRefused("Still restoring work"));
      },
    });
    const welcome = (build: string) => {
      socket.onopen!();
      socket.onmessage!({
        data: JSON.stringify({
          t: "welcome",
          protocol: PROTOCOL_VERSION,
          messages: fixtureMessagePolicy,
          requests: fixtureRequests(),
          sidecar: {
            build,
            instance: build,
            version: "test",
            harness: { kind: "test", version: "test", url: "" },
          },
        }),
      });
    };
    const check = () => states.at(-1)?.outage?.check.kind;
    try {
      await connection.connect();
      welcome("a");
      socket!.onclose!();
      for (let i = 0; i < 3; i++) {
        await connection.connect();
        socket!.onclose!();
      }
      clock.advanceTo(9999);
      assertEquals(states.map(({ kind }) => kind), ["away", "live", "away"]);
      clock.advanceTo(10_000);
      assertEquals(states.map(({ kind }) => kind), [
        "away",
        "live",
        "away",
        "unreachable",
      ]);
      assertEquals(check(), "waiting");
      await connection.reload();
      assertEquals(reloads, 0);
      assertEquals(check(), "waiting");
      reachable = true;
      await connection.reload();
      assertEquals(reloads, 0);
      assertEquals(check(), "back");
      assertEquals(states.at(-1)?.outage?.check.attempts, 2);
      const retry = connection.reload();
      assertEquals(states.at(-1)?.refused, undefined);
      await retry;
      assertEquals(reloads, 1);
      assertEquals(states.at(-1)?.refused, "Still restoring work");
      // Dismissing the signal does not affect the subsequent welcome.
      connection.dismissOutage(states.at(-1)!.outage!.since);
      await connection.connect();
      welcome("b");
      assertEquals(
        states.at(-1),
        local
          ? { kind: "updated", reason: "assets", build: "b" }
          : { kind: "live", restarted: { instance: "b", updated: true } },
      );
    } finally {
      connection.stop();
    }
  }
});

/** A page whose own server answers its socket with the given build. */
function answeringPage(options: {
  reload(spend?: () => boolean): Promise<void>;
  autoUpgrade?: { spent(key: string): boolean; spend(key: string): boolean };
  health?(): void;
}) {
  let socket!: {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    readyState: number;
    close(): void;
    send(): void;
  };
  const bootstrap = bootstrapFetch();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, {
    page: { build: "a" },
    policy: fixtureRequestPolicy,
    fetcher: (url, init) => {
      if (String(url).endsWith("/health")) {
        options.health?.();
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return bootstrap(url, init);
    },
    socket() {
      socket = { close() {}, send() {}, readyState: WebSocket.OPEN };
      return socket as unknown as WebSocket;
    },
    reload: options.reload,
    autoUpgrade: options.autoUpgrade,
  });
  return {
    connection,
    async welcome(build: string) {
      await connection.connect();
      socket.onopen!();
      socket.onmessage!({
        data: JSON.stringify({
          t: "welcome",
          protocol: PROTOCOL_VERSION,
          messages: fixtureMessagePolicy,
          requests: fixtureRequests(),
          sidecar: {
            build,
            instance: build,
            version: "test",
            harness: { kind: "test", version: "test", url: "" },
          },
        }),
      });
      await Promise.resolve();
    },
  };
}

Deno.test("Reload follows the connection's answer and never probes the server again", async () => {
  let probes = 0;
  const steps: string[] = [];
  let saved: string | null = null;
  const tab = createReload({
    storage: {
      getItem: () => saved,
      setItem(_key, value) {
        steps.push("checkpoint");
        saved = value;
      },
    },
    navigate: () => steps.push("navigate"),
  });
  const page = answeringPage({
    reload: (spend) => tab.run(spend),
    health: () => probes++,
  });
  try {
    await page.welcome("b");
    // The server answered with a new build: the owner says it is reachable.
    await page.connection.reload();
    assertEquals(steps, ["checkpoint", "navigate"]);
    assertEquals(probes, 0);
  } finally {
    page.connection.stop();
  }
});

Deno.test("the automatic upgrade is spent only as the page navigates", async () => {
  const claims = new Set<string>();
  const autoUpgrade = {
    spent: (key: string) => claims.has(key),
    spend(key: string) {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
  };
  // The tab's work can't be saved yet: this attempt did not reload the page.
  const refusals: (boolean | undefined)[] = [];
  const refusing = answeringPage({
    autoUpgrade,
    reload(spend) {
      refusals.push(spend === undefined);
      return Promise.reject(new ReloadRefused("Still restoring work"));
    },
  });
  try {
    await refusing.welcome("b");
    await Promise.resolve();
    // One automatic attempt; its refusal does not start another one.
    assertEquals(refusals, [false]);
    assertEquals(claims.size, 0);
    // A manual Reload is the user's, not the automatic attempt.
    await refusing.connection.reload();
    assertEquals(refusals, [false, true]);
    assertEquals(claims.size, 0);
  } finally {
    refusing.connection.stop();
  }
  // The next page's attempt navigates, and only then is it spent.
  const navigations: string[] = [];
  const reloading = () =>
    answeringPage({
      autoUpgrade,
      reload(spend) {
        if (!spend || spend()) navigations.push("navigate");
        return Promise.resolve();
      },
    });
  const upgrading = reloading();
  try {
    await upgrading.welcome("b");
    assertEquals(navigations, ["navigate"]);
    assertEquals([...claims], ["assets:b"]);
  } finally {
    upgrading.connection.stop();
  }
  // Back on the old build after that reload: no automatic reload again.
  const returned = reloading();
  try {
    await returned.welcome("b");
    assertEquals(navigations, ["navigate"]);
  } finally {
    returned.connection.stop();
  }
});

Deno.test("outage health checks back off, coalesce and release on dismissal", async () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  let state: ServerContinuity | undefined;
  let calls = 0, healthy = false;
  let nextWaiting = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  let active: AbortSignal | undefined;
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    continuity(next) {
      state = next;
      if (next.outage?.check.kind === "waiting") nextWaiting.resolve();
    },
    frame() {},
  }, {
    graceMs: 10,
    fetcher: (_url, options) => {
      calls++;
      active = options?.signal ?? undefined;
      return healthy
        ? held.promise
        : Promise.resolve(new Response(null, { status: 503 }));
    },
  });
  try {
    clock.advanceTo(10);
    for (const delay of [1000, 2000, 4000, 8000, 10_000, 10_000]) {
      nextWaiting = Promise.withResolvers<void>();
      const count = calls;
      assertEquals(state?.outage?.check.attempts, count);
      clock.advanceTo(clock.now() + delay - 1);
      assertEquals(calls, count);
      clock.advanceTo(clock.now() + 1);
      assertEquals(calls, count + 1);
      assertEquals(state?.outage?.check, { kind: "checking", attempts: calls });
      await nextWaiting.promise;
    }
    healthy = true;
    globalThis.dispatchEvent(new Event("online"));
    const count = calls;
    assertEquals(count, 7);
    await connection.reload();
    assertEquals(calls, count);
    const since = state!.outage!.since;
    connection.dismissOutage(since - 1);
    assert(!active?.aborted);
    connection.dismissOutage(since);
    assert(active?.aborted);
    held.resolve(new Response());
    await Promise.resolve();
    await Promise.resolve();
    globalThis.dispatchEvent(new Event("online"));
    clock.advanceTo(clock.now() + 10_000);
    assertEquals(calls, count);
    assertEquals(clock.pending, 0);
    assertEquals(state?.outage, undefined);
  } finally {
    connection.stop();
  }
});

Deno.test("frame epoch fences distinguish view, directory and self-fenced streams", () => {
  const epochs = { viewEpoch: 3, directoryEpoch: 2 };
  const selfFenced = [
    "inbox.summaries",
    "inbox.opened",
    "inbox.patch",
    "inbox.settlement",
    "load.chunk",
    "sessions.changed",
  ] as const;
  for (const t of selfFenced) {
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 2 }, epochs), false, t);
  }
  for (const t of ["inbox.selectedEntity", "view.ready"] as const) {
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 2 }, epochs), true, t);
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 3 }, epochs), false, t);
  }
  for (const t of ["inbox.snapshot", "inbox.lamps"] as const) {
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 1 }, epochs), true, t);
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 2 }, epochs), false, t);
  }
  assertEquals(shouldDropStaleEpochFrame({ t: "ping" }, epochs), false);
});

Deno.test("directory invalidations, summaries and opened echoes survive a newer selection in that directory", async () => {
  const frames: ServerFrame[] = [];
  const socket = {
    onopen: () => {},
    onmessage: (_event: { data: string }) => {},
    readyState: WebSocket.OPEN,
    close() {},
    send() {},
  };
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame: (frame) => {
      frames.push(frame);
    },
  }, {
    policy: fixtureRequestPolicy,
    fetcher: bootstrapFetch(),
    socket: () => socket as unknown as WebSocket,
  });
  const receive = (frame: ServerFrame) =>
    socket.onmessage({ data: JSON.stringify(frame) });
  try {
    await connection.connect();
    const view = { directory: "/repo", crumbs: [], rows: [] };
    connection.view({ ...view, selected: "tstv1-first" });
    socket.onopen();
    receive({
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      messages: fixtureMessagePolicy,
      requests: fixtureRequests(),
      sidecar: {
        build: "a",
        instance: "a",
        version: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    });
    frames.length = 0;
    const epoch = connection.viewEpoch;
    connection.view({ ...view, selected: "tstv1-newer" });
    const changed = {
      t: "sessions.changed",
      directory: "/repo",
      epoch,
    } as const;
    const summaries = {
      t: "inbox.summaries",
      epoch,
      generation: "inbox",
      from: 0,
      revision: 1,
      summaries: [],
    } as const satisfies ServerFrame;
    const opened = {
      t: "inbox.opened",
      epoch,
      generation: "inbox",
      echoes: [],
    } as const satisfies ServerFrame;
    receive({ t: "harness", state: "reconnecting", epoch });
    receive(changed);
    receive(summaries);
    receive(opened);
    assertEquals(frames, [changed, summaries, opened]);
  } finally {
    connection.stop();
  }
});

Deno.test("outage health reachability resets reconnect backoff and wakes WS connect immediately unless reloading", async () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  let socket!: {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    readyState: number;
    close(): void;
    send(): void;
  };
  let reachable = false;
  let sessionFetches = 0;
  let socketOpens = 0;
  let nextSocket = Promise.withResolvers<void>();
  const bootstrap = bootstrapFetch();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, {
    policy: {
      ...fixtureRequestPolicy,
      retrybase: 1000,
      retrymax: 30_000,
    },
    fetcher: (url, init) => {
      if (String(url).endsWith("/health")) {
        return Promise.resolve(
          new Response(null, { status: reachable ? 200 : 503 }),
        );
      }
      if (String(url).endsWith("/session")) {
        sessionFetches++;
        if (!reachable) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
      return bootstrap(url, init);
    },
    socket() {
      socketOpens++;
      socket = { close() {}, send() {}, readyState: WebSocket.OPEN };
      nextSocket.resolve();
      return socket as unknown as WebSocket;
    },
  });
  try {
    reachable = true;
    await connection.connect();
    socket.onopen!();
    socket.onmessage!({
      data: JSON.stringify({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        messages: fixtureMessagePolicy,
        requests: fixtureRequests(),
        sidecar: {
          build: "a",
          instance: "a",
          version: "test",
          harness: { kind: "test", version: "test", url: "" },
        },
      }),
    });
    // Outage starts: escalate WS reconnect backoff up to 30s and elapse 10s grace.
    reachable = false;
    socket.onclose!();
    for (let i = 0; i < 6; i++) {
      clock.advanceTo(clock.now() + 30_000);
      for (let t = 0; t < 4; t++) await Promise.resolve();
    }
    // Now server becomes healthy right before a health check while WS #retry still has ~20s+ left.
    reachable = true;
    const beforeSession = sessionFetches;
    const beforeSockets = socketOpens;
    nextSocket = Promise.withResolvers<void>();
    // Advance just enough for the next 10s health check (less than the 30s WS retry).
    clock.advanceTo(clock.now() + 10_000);
    await nextSocket.promise;
    assert(
      sessionFetches > beforeSession,
      `expected health reachability to wake connect() immediately, sessionFetches stayed ${sessionFetches}`,
    );
    assert(
      socketOpens > beforeSockets,
      `expected health reachability to open a fresh WS immediately, socketOpens stayed ${socketOpens}`,
    );
    assertEquals(
      shouldWakeReconnect({
        reloading: false,
        stopped: false,
        welcomed: false,
        connecting: false,
        retryPending: true,
        attempt: 4,
      }),
      true,
    );
    assertEquals(
      shouldWakeReconnect({
        reloading: true,
        stopped: false,
        welcomed: false,
        connecting: false,
        retryPending: true,
        attempt: 4,
      }),
      false,
    );
    assertEquals(
      shouldWakeReconnect({
        reloading: false,
        stopped: false,
        welcomed: false,
        connecting: false,
        retryPending: false,
        attempt: 0,
      }),
      false,
    );
  } finally {
    connection.stop();
  }
});

Deno.test("reachedContinuity preserves outage back state while reconnecting and clears it on live or updated", () => {
  const checking: ServerContinuity = {
    kind: "unreachable",
    since: 10,
    outage: { since: 10, check: { kind: "checking", attempts: 1 } },
  };
  assertEquals(reachedContinuity(checking, checking), {
    kind: "unreachable",
    since: 10,
    outage: { since: 10, check: { kind: "back", attempts: 1 } },
  });
  assertEquals(reachedContinuity(checking, { kind: "live" }), {
    kind: "live",
  });
  assertEquals(
    reachedContinuity(checking, {
      kind: "live",
      restarted: { instance: "b", updated: false },
    }),
    { kind: "live", restarted: { instance: "b", updated: false } },
  );
  assertEquals(
    reachedContinuity(checking, {
      kind: "updated",
      reason: "assets",
      build: "b",
    }),
    { kind: "updated", reason: "assets", build: "b" },
  );
});

Deno.test("live WebSocket recovery clears outage after HTTP health answered OTK is back", async () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const states: ServerContinuity[] = [];
  let socket!: {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    readyState: number;
    close(): void;
    send(): void;
  };
  let healthOk = false;
  let sessionOk = false;
  const bootstrap = bootstrapFetch();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    continuity: (value) => states.push(value),
    frame() {},
  }, {
    page: { build: "same" },
    policy: fixtureRequestPolicy,
    fetcher: (url, init) => {
      if (String(url).endsWith("/health")) {
        return Promise.resolve(
          new Response(
            healthOk ? JSON.stringify({ build: "same" }) : null,
            {
              status: healthOk ? 200 : 503,
              headers: healthOk ? { "content-type": "application/json" } : {},
            },
          ),
        );
      }
      if (String(url).endsWith("/session") && !sessionOk) {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return bootstrap(url, init);
    },
    socket() {
      socket = { close() {}, send() {}, readyState: WebSocket.OPEN };
      return socket as unknown as WebSocket;
    },
  });
  try {
    // 10s grace elapses during slow startup -> unreachable + health checks.
    clock.advanceTo(10_000);
    assertEquals(states.at(-1)?.kind, "unreachable");
    // 1s later health check answers 200 with matching build -> "OTK is back" while WS still reconnecting.
    healthOk = true;
    clock.advanceTo(11_000);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assertEquals(states.at(-1)?.kind, "unreachable");
    assertEquals(states.at(-1)?.outage?.check, { kind: "back", attempts: 1 });
    // Now WS connects and completes welcome with matching build -> kind: "live" with outage cleared.
    sessionOk = true;
    await connection.connect();
    socket.onopen!();
    socket.onmessage!({
      data: JSON.stringify({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        messages: fixtureMessagePolicy,
        requests: fixtureRequests(),
        sidecar: {
          build: "same",
          instance: "inst-1",
          version: "test",
          harness: { kind: "test", version: "test", url: "" },
        },
      }),
    });
    assertEquals(states.at(-1), { kind: "live" });
    assertEquals(states.at(-1)?.outage, undefined);
  } finally {
    connection.stop();
  }
});

Deno.test("orderedReconnectSubscriptions places the selected session first and preserves other order", () => {
  const subs = new Map<string, string>([
    ["bg-1", "p1"],
    ["bg-2", "p2"],
    ["sel", "p3"],
    ["bg-3", "p4"],
  ]);
  assertEquals(
    orderedReconnectSubscriptions(subs, "sel"),
    [
      ["sel", "p3"],
      ["bg-1", "p1"],
      ["bg-2", "p2"],
      ["bg-3", "p4"],
    ],
  );
  assertEquals(
    orderedReconnectSubscriptions(subs, "bg-1"),
    [
      ["bg-1", "p1"],
      ["bg-2", "p2"],
      ["sel", "p3"],
      ["bg-3", "p4"],
    ],
  );
  assertEquals(
    orderedReconnectSubscriptions(subs, "missing"),
    [...subs],
  );
  assertEquals(
    orderedReconnectSubscriptions(subs, undefined),
    [...subs],
  );
  assertEquals(
    orderedReconnectSubscriptions(new Map(), "sel"),
    [],
  );
});

Deno.test("SidecarConnection reconnect subscribes the selected session ahead of older warm subscriptions", async () => {
  const sent: { t: string; sessionID?: string; from?: unknown }[] = [];
  let socket!: {
    readyState: number;
    onopen?(): void;
    onmessage?(event: { data: string }): void;
    onclose?(): void;
    send(data: string): void;
    close(): void;
  };
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, {
    fetcher: bootstrapFetch(),
    socket() {
      socket = {
        readyState: WebSocket.OPEN,
        send(data: string) {
          sent.push(JSON.parse(data));
        },
        close() {
          this.readyState = WebSocket.CLOSED;
        },
      };
      return socket as unknown as WebSocket;
    },
  });
  const welcome = {
    t: "welcome",
    protocol: PROTOCOL_VERSION,
    transcriptResume: true,
    contentHead: true,
    messages: fixtureMessagePolicy,
    requests: fixtureRequests(),
    sidecar: {
      build: "b1",
      instance: "inst-1",
      version: "test",
      harness: { kind: "test", version: "test", url: "" },
    },
  };
  const pos = (seq: number) => ({
    clock: { epoch: "e1", seq },
    version: { generation: 0, revision: 0 },
  });
  try {
    // Subscribe older warm background sessions BEFORE the currently selected session.
    connection.subscribe("bg-1", true, () => pos(1));
    connection.subscribe("bg-2", true, () => pos(2));
    connection.subscribe("sel", true, () => pos(3));
    connection.subscribe("bg-3", true, () => pos(4));
    connection.view({ selected: "sel", crumbs: [], rows: [] });

    await connection.connect();
    socket.onopen!();
    socket.onmessage!({ data: JSON.stringify(welcome) });

    const firstSubs = sent.filter((f) => f.t === "subscribe");
    assertEquals(
      firstSubs.map((f) => f.sessionID),
      ["sel", "bg-1", "bg-2", "bg-3"],
      "initial connect must subscribe selected session first",
    );

    // Switch selection to bg-2 and reconnect -> bg-2 must now be subscribed FIRST.
    connection.view({ selected: "bg-2", crumbs: [], rows: [] });
    sent.length = 0;
    await connection.connect();
    socket.onopen!();
    socket.onmessage!({ data: JSON.stringify(welcome) });

    const reconnectSubs = sent.filter((f) => f.t === "subscribe");
    assertEquals(
      reconnectSubs.map((f) => f.sessionID),
      ["bg-2", "bg-1", "sel", "bg-3"],
      "reconnect must subscribe newly selected session ahead of older warm subscriptions",
    );
  } finally {
    connection.stop();
  }
});
