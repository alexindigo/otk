// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assert, assertEquals } from "@std/assert";
import {
  type ClientFrame,
  PROTOCOL_VERSION,
  type ServerFrame,
} from "@otk/protocol";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequestPolicy,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";
import {
  orderedReconnectSubscriptions,
  probeTimeoutMs,
  reachedContinuity,
  shouldDropStaleEpochFrame,
  shouldWakePendingRetry,
  shouldWakeReconnect,
  SidecarConnection,
} from "../connection.ts";
import { browserEnvironment, observeNetworkReturn } from "../environment.ts";
import { createReload, ReloadRefused } from "../reload.ts";
import type { ServerContinuity } from "../server-continuity.ts";

/** Optional browser signals without changing the legacy manual lifecycle. */
function networkReturnEnvironment() {
  const environment = manualEnvironment();
  const network = new Set<() => void>();
  const pageshow = new Set<(persisted: boolean) => void>();
  return {
    ...environment,
    lifecycle: {
      ...environment.lifecycle,
      onNetworkChange(listener: () => void) {
        network.add(listener);
        return () => void network.delete(listener);
      },
      onPageShow(listener: (persisted: boolean) => void) {
        pageshow.add(listener);
        return () => void pageshow.delete(listener);
      },
    },
    changeNetwork() {
      for (const listener of [...network]) listener();
    },
    showPage(persisted: boolean) {
      for (const listener of [...pageshow]) listener(persisted);
    },
    get optionalListeners() {
      return network.size + pageshow.size;
    },
  };
}

/** Real bootstrap failures with explicitly driven reconnect and health results. */
function retryWakePage(options: {
  retrybase?: number;
  reload?(): Promise<void>;
} = {}) {
  const environment = networkReturnEnvironment();
  const counts = { session: 0, health: 0, socket: 0 };
  const states: ServerContinuity[] = [];
  const statuses: string[] = [];
  let retryAfter = 0, healthReachable = false;
  let auth: "failed" | "ready" | "login required" | "setup required" = "failed";
  const bootstraps = new Map(
    (["ready", "login required", "setup required"] as const).map((state) => [
      state,
      bootstrapFetch({
        authenticated: state !== "login required",
        setupRequired: state === "setup required",
        authType: "password",
        principal: "fixture",
        requests: fixtureRequests(),
      }),
    ]),
  );
  let back = Promise.withResolvers<void>();
  const sockets: {
    readyState: number;
    onopen?(): void;
    onmessage?(event: { data: string }): void;
    onclose?(): void;
    close(): void;
    send(): void;
  }[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status(value) {
      statuses.push(value);
    },
    continuity(value) {
      states.push(value);
      if (value.outage?.check.kind === "back") back.resolve();
    },
    frame() {},
  }, {
    environment,
    policy: {
      ...fixtureRequestPolicy,
      retrybase: options.retrybase ?? 30_000,
    },
    reload: options.reload,
    fetcher(input, init) {
      if (String(input).endsWith("/health")) {
        counts.health++;
        return Promise.resolve(
          new Response(null, { status: healthReachable ? 200 : 503 }),
        );
      }
      if (String(input).endsWith("/session")) counts.session++;
      if (auth === "failed") {
        return Promise.resolve(
          new Response(null, {
            status: 503,
            headers: retryAfter > 0
              ? { "Retry-After": String(retryAfter / 1000) }
              : undefined,
          }),
        );
      }
      return bootstraps.get(auth)!(input, init);
    },
    socket() {
      counts.socket++;
      const socket = {
        readyState: WebSocket.OPEN,
        close() {},
        send() {},
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const attempts: ReturnType<SidecarConnection["connect"]>[] = [];
  const connect = connection.connect.bind(connection);
  connection.connect = (discovered) => {
    const attempt = connect(discovered);
    attempts.push(attempt);
    return attempt;
  };
  return {
    environment,
    connection,
    counts,
    states,
    statuses,
    sockets,
    attempts,
    setAuth(value: typeof auth) {
      auth = value;
    },
    setRetryAfter(ms: number) {
      retryAfter = ms;
    },
    setHealthReachable() {
      healthReachable = true;
    },
    nextBack() {
      back = Promise.withResolvers<void>();
      return back.promise;
    },
  };
}

Deno.test("observeNetworkReturn filters visibility and restoration and releases every signal", () => {
  const environment = networkReturnEnvironment();
  const reasons: string[] = [];
  const release = observeNetworkReturn(
    environment.lifecycle,
    (reason) => reasons.push(reason),
  );
  assertEquals(environment.optionalListeners, 2);
  environment.goOnline();
  environment.setVisibility("hidden");
  environment.setVisibility("visible");
  environment.changeNetwork();
  environment.showPage(false);
  environment.showPage(true);
  assertEquals(reasons, ["online", "visible", "network", "pageshow"]);
  release();
  release();
  assertEquals(environment.optionalListeners, 0);
  environment.goOnline();
  environment.setVisibility("hidden");
  environment.setVisibility("visible");
  environment.changeNetwork();
  environment.showPage(true);
  assertEquals(reasons, ["online", "visible", "network", "pageshow"]);
  assertEquals(environment.clock.pending, 0);
});

Deno.test("observeNetworkReturn accepts lifecycles without optional browser signals", () => {
  const environment = manualEnvironment();
  const reasons: string[] = [];
  const release = observeNetworkReturn(
    environment.lifecycle,
    (reason) => reasons.push(reason),
  );
  environment.goOnline();
  environment.setVisibility("hidden");
  environment.setVisibility("visible");
  release();
  environment.goOnline();
  assertEquals(reasons, ["online", "visible"]);
  assertEquals(environment.clock.pending, 0);
});

Deno.test("browser network and pageshow subscriptions resolve optional globals and release listeners", () => {
  const lifecycle = browserEnvironment().lifecycle;
  const navigator = globalThis.navigator;
  const original = Object.getOwnPropertyDescriptor(navigator, "connection");
  const network = new EventTarget();
  const seen: (string | boolean)[] = [];
  let releaseNetwork: (() => void) | undefined;
  let releasePage: (() => void) | undefined;
  try {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: undefined,
    });
    lifecycle.onNetworkChange!(() => seen.push("unsupported"))();
    Object.defineProperty(navigator, "connection", { value: network });
    releaseNetwork = lifecycle.onNetworkChange!(() => seen.push("network"));
    releasePage = lifecycle.onPageShow!((persisted) => seen.push(persisted));
    network.dispatchEvent(new Event("change"));
    for (const persisted of [false, true]) {
      globalThis.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted }),
      );
    }
    globalThis.dispatchEvent(new Event("pageshow"));
    assertEquals(seen, ["network", false, true, false]);
    releaseNetwork();
    releasePage();
    network.dispatchEvent(new Event("change"));
    globalThis.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted: true }),
    );
    assertEquals(seen, ["network", false, true, false]);
  } finally {
    releaseNetwork?.();
    releasePage?.();
    if (original) Object.defineProperty(navigator, "connection", original);
    else Reflect.deleteProperty(navigator, "connection");
  }
});

Deno.test("shouldWakePendingRetry requires a pending idle retry at or beyond the server floor", () => {
  const eligible = {
    stopped: false,
    reloading: false,
    welcomed: false,
    connecting: false,
    retryPending: true,
    now: 100,
    retryNotBefore: 100,
  };
  assert(shouldWakePendingRetry(eligible));
  assert(shouldWakePendingRetry({ ...eligible, retryNotBefore: 0 }));
  assert(!shouldWakePendingRetry({ ...eligible, now: 99 }));
  for (const state of ["stopped", "reloading", "welcomed", "connecting"]) {
    assert(!shouldWakePendingRetry({ ...eligible, [state]: true }), state);
  }
  assert(!shouldWakePendingRetry({ ...eligible, retryPending: false }));
});

Deno.test("network return wakes pre-grace retry without waiting for the backoff deadline", async () => {
  const page = retryWakePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    assertEquals(page.counts.session, 1);
    assertEquals(page.states.at(-1)?.kind, "away");
    page.environment.goOnline();
    assertEquals(page.attempts.length, 2);
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 2);
    assertEquals(page.counts.health, 0);
    assertEquals(page.environment.now(), 0);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("network and health returns respect Retry-After then wake at its floor", async () => {
  const page = retryWakePage();
  using _timers = page.environment.clock.install();
  try {
    page.setRetryAfter(20_000);
    await page.connection.connect();
    page.environment.advance(1000);
    page.environment.goOnline();
    assertEquals(page.counts, { session: 1, health: 0, socket: 0 });
    page.environment.advance(9000);
    page.setHealthReachable();
    const back = page.nextBack();
    page.environment.goOnline();
    await back;
    assertEquals(page.states.at(-1)?.outage?.check.kind, "back");
    assertEquals(page.counts, { session: 1, health: 1, socket: 0 });
    page.environment.advance(9999);
    page.environment.goOnline();
    assertEquals(page.counts.session, 1);
    page.setRetryAfter(0);
    page.environment.advance(1);
    page.environment.goOnline();
    assertEquals(page.attempts.length, 2);
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 2);
    // The expired floor is not renewed when the next failure has no header.
    page.environment.goOnline();
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 3);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("failed rapid attempts preserve an unexpired Retry-After floor for signals and timers", async () => {
  const page = retryWakePage({ retrybase: 1000 });
  using _timers = page.environment.clock.install();
  try {
    page.setRetryAfter(20_000);
    await page.connection.connect();
    page.environment.advance(1000);
    page.setRetryAfter(0);
    await page.connection.connect();
    page.environment.goOnline();
    assertEquals(page.counts.session, 2);
    page.environment.advance(18_999);
    assertEquals(page.counts.session, 2);
    page.environment.advance(1);
    assertEquals(page.attempts.length, 3);
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 3);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("online and visible wake failed connects after health reported back and stopped checks", async () => {
  const page = retryWakePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    page.environment.advance(10_000);
    page.setHealthReachable();
    await page.connection.reload();
    await page.attempts.at(-1);
    assertEquals(page.states.at(-1)?.outage?.check.kind, "back");
    assertEquals(page.counts, { session: 2, health: 1, socket: 0 });
    page.environment.goOnline();
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 3);
    page.environment.setVisibility("hidden");
    assertEquals(page.counts.session, 3);
    page.environment.setVisibility("visible");
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 4);
    assertEquals(page.counts.health, 1);
    assertEquals(page.environment.now(), 10_000);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("network changes and persisted pageshow wake pending retries and coalesce during connect", async () => {
  const page = retryWakePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    page.environment.showPage(false);
    assertEquals(page.counts.session, 1);
    page.environment.changeNetwork();
    assertEquals(page.attempts.length, 2);
    page.environment.goOnline();
    page.environment.showPage(true);
    assertEquals(
      page.attempts.length,
      2,
      "an active connect is never replaced",
    );
    await page.attempts.at(-1);
    page.environment.showPage(false);
    assertEquals(page.counts.session, 2);
    page.environment.showPage(true);
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 3);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
    assertEquals(page.environment.optionalListeners, 0);
  }
});

for (const state of ["stopped", "login required", "setup required"] as const) {
  Deno.test(`network return never wakes ${state} connections or adds idle timers`, async () => {
    const page = retryWakePage();
    using _timers = page.environment.clock.install();
    try {
      if (state !== "stopped") page.setAuth(state);
      await page.connection.connect();
      if (state === "stopped") page.connection.stop();
      else assertEquals(page.statuses.at(-1), state);
      assertEquals(page.environment.clock.pending, 0);
      page.environment.goOnline();
      page.environment.setVisibility("hidden");
      page.environment.setVisibility("visible");
      page.environment.changeNetwork();
      page.environment.showPage(false);
      page.environment.showPage(true);
      page.environment.advance(60_000);
      assertEquals(page.counts, { session: 1, health: 0, socket: 0 });
      assertEquals(page.environment.clock.pending, 0);
    } finally {
      page.connection.stop();
      assertEquals(page.environment.optionalListeners, 0);
    }
  });
}

Deno.test("network return never wakes a client-outdated connection", async () => {
  const page = retryWakePage();
  using _timers = page.environment.clock.install();
  try {
    page.setAuth("ready");
    await page.connection.connect();
    const socket = page.sockets.at(-1)!;
    socket.onopen!();
    socket.onmessage!({
      data: JSON.stringify({ t: "welcome", protocol: PROTOCOL_VERSION + 1 }),
    });
    assertEquals(page.statuses.at(-1), "client outdated");
    page.environment.goOnline();
    page.environment.changeNetwork();
    page.environment.setVisibility("hidden");
    page.environment.setVisibility("visible");
    page.environment.showPage(true);
    assertEquals(page.counts, { session: 1, health: 0, socket: 1 });
    assertEquals(page.environment.clock.pending, 0);
  } finally {
    page.connection.stop();
  }
});

Deno.test("network return leaves retries alone while a reload checkpoint is active", async () => {
  const reload = Promise.withResolvers<void>();
  const page = retryWakePage({ reload: () => reload.promise });
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const reloading = page.connection.reload();
    page.environment.goOnline();
    page.environment.changeNetwork();
    page.environment.setVisibility("hidden");
    page.environment.setVisibility("visible");
    page.environment.showPage(true);
    assertEquals(page.counts.session, 1);
    reload.resolve();
    await reloading;
    page.environment.goOnline();
    await page.attempts.at(-1);
    assertEquals(page.counts.session, 2);
  } finally {
    reload.resolve();
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

class ProbeSocket {
  readyState: number = WebSocket.OPEN;
  closes = 0;
  sent: ClientFrame[] = [];
  onopen?: (() => void) | null;
  onmessage?: ((event: { data: string }) => void) | null;
  onclose?: (() => void) | null;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closes++;
    this.readyState = WebSocket.CLOSED;
  }
  receive(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  probes(): Extract<ClientFrame, { t: "ping" }>[] {
    return this.sent.filter((frame) => frame.t === "ping");
  }
}

/** A welcomed socket whose responses and network hints the test drives. */
function probePage(clientPing = true, graceMs?: number) {
  const environment = networkReturnEnvironment();
  const sockets: ProbeSocket[] = [];
  const statuses: string[] = [];
  const states: ServerContinuity[] = [];
  const frames: ServerFrame[] = [];
  const bootstrap = bootstrapFetch();
  let holdSession = false;
  const connection = new SidecarConnection("http://example.test", {
    status: (state) => statuses.push(state),
    continuity: (state) => states.push(state),
    frame(frame) {
      frames.push(frame);
    },
  }, {
    environment,
    graceMs,
    policy: fixtureRequestPolicy,
    fetcher(input, init) {
      if (!holdSession || !String(input).endsWith("/session")) {
        return bootstrap(input, init);
      }
      const signal = init?.signal;
      assert(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }
      });
    },
    socket() {
      const socket = new ProbeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const attempts: ReturnType<SidecarConnection["connect"]>[] = [];
  const connect = connection.connect.bind(connection);
  connection.connect = (discovered) => {
    const attempt = connect(discovered);
    attempts.push(attempt);
    return attempt;
  };
  const welcome = (socket: ProbeSocket) => {
    socket.onopen!();
    socket.receive({
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      ...(clientPing ? { clientPing: true } : {}),
      inboxFlow: true,
      messages: fixtureMessagePolicy,
      requests: fixtureRequests(),
      sidecar: {
        build: "test",
        instance: "boot",
        version: "test",
        harness: { kind: "test", version: "1", url: "" },
      },
    });
  };
  return {
    environment,
    connection,
    sockets,
    statuses,
    states,
    frames,
    attempts,
    welcome,
    holdBootstrap() {
      holdSession = true;
    },
  };
}

Deno.test("probeTimeoutMs borrows one quarter of silence with integer 1-5 second bounds", () => {
  assertEquals(probeTimeoutMs(), 5000);
  for (
    const [silencems, expected] of [
      [1, 1000],
      [3999, 1000],
      [4000, 1000],
      [7999, 1999],
      [12_000, 3000],
      [20_000, 5000],
      [60_000, 5000],
    ]
  ) {
    assertEquals(
      probeTimeoutMs({ ...fixtureRequestPolicy, silencems }),
      expected,
    );
  }
});

Deno.test("healthy negotiated socket answers each transition probe without status or continuity churn", async () => {
  const page = probePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const socket = page.sockets[0];
    page.welcome(socket);
    const hello = socket.sent.find((frame) => frame.t === "hello");
    assert(hello?.t === "hello");
    assertEquals(hello.clientPing, true);
    assert(page.connection.connected);
    const statuses = [...page.statuses], states = [...page.states];
    const frames = [...page.frames];
    const signals = [
      () => page.environment.goOnline(),
      () => page.environment.changeNetwork(),
      () => page.environment.showPage(true),
      () => {
        page.environment.setVisibility("hidden");
        page.environment.setVisibility("visible");
      },
    ];
    for (const [index, signal] of signals.entries()) {
      signal();
      assertEquals(socket.probes().at(-1), { t: "ping", id: index + 1 });
      assert(page.connection.connected);
      socket.receive({ t: "pong", id: index + 1 });
      page.environment.advance(probeTimeoutMs(fixtureRequestPolicy));
      assertEquals(socket.closes, 0);
      assertEquals(page.sockets.length, 1);
      assertEquals(page.statuses, statuses);
      assertEquals(page.states, states);
      assertEquals(page.frames, frames, "pong is transport-only");
    }
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("wrong pong ID neither clears nor extends the active probe", async () => {
  const page = probePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const socket = page.sockets[0];
    page.welcome(socket);
    page.environment.goOnline();
    page.environment.advance(1000);
    socket.receive({ t: "pong", id: 99 });
    page.environment.advance(3999);
    assertEquals(socket.closes, 0);
    page.environment.advance(1);
    assertEquals(socket.closes, 1);
    assertEquals(page.attempts.length, 2);
    await page.attempts.at(-1);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("half-open socket coalesces network bursts and reconnects at the original probe deadline", async () => {
  const page = probePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const socket = page.sockets[0];
    page.welcome(socket);
    const statuses = [...page.statuses], states = [...page.states];
    page.environment.goOnline();
    page.environment.advance(1000);
    page.environment.changeNetwork();
    page.environment.showPage(true);
    page.environment.goOnline();
    page.environment.advance(3999);
    page.environment.goOnline();
    assertEquals(socket.probes(), [{ t: "ping", id: 1 }]);
    assertEquals(socket.closes, 0);
    assertEquals(page.statuses, statuses);
    assertEquals(page.states, states);
    page.environment.advance(1);
    assertEquals(socket.closes, 1);
    assertEquals(page.attempts.length, 2, "no reconnect backoff");
    assert(!page.connection.connected);
    await page.attempts.at(-1);
    const replacement = page.sockets[1];
    page.welcome(replacement);
    assert(page.connection.connected);
    assertEquals(replacement.closes, 0);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

for (const failure of ["send failure", "timeout"] as const) {
  Deno.test(`probe ${failure} publishes loss and starts grace while immediate reconnect is held`, async () => {
    const graceMs = 2000;
    const page = probePage(true, graceMs);
    using _timers = page.environment.clock.install();
    try {
      await page.connection.connect();
      const socket = page.sockets[0];
      page.welcome(socket);
      assertEquals(page.states.at(-1), { kind: "live" });
      page.environment.advance(123);
      page.holdBootstrap();
      if (failure === "send failure") {
        socket.send = () => {
          throw new Error("Broken socket send");
        };
      }
      page.environment.goOnline();
      if (failure === "timeout") {
        page.environment.advance(probeTimeoutMs(fixtureRequestPolicy));
      }
      const since = page.environment.now();
      assertEquals(socket.closes, 1);
      assert(!page.connection.connected);
      assertEquals(page.states.at(-1), { kind: "away", since });
      assertEquals(page.statuses, ["connecting", "connected", "reconnecting"]);
      assertEquals(page.attempts.length, 2, "reconnect starts without backoff");
      assertEquals(page.sockets.length, 1, "replacement bootstrap is held");
      page.environment.goOnline();
      assertEquals(page.attempts.length, 2, "hints do not replace the attempt");
      page.environment.advance(graceMs - 1);
      assertEquals(page.states.at(-1), { kind: "away", since });
      page.environment.advance(1);
      assertEquals(page.states.at(-1)?.kind, "unreachable");
      assertEquals(page.states.at(-1)?.outage?.since, since);
      assertEquals(page.states.at(-1)?.outage?.check.kind, "waiting");
      assertEquals(page.attempts.length, 2);
      assertEquals(page.sockets.length, 1);
      assertEquals(page.statuses.at(-1), "reconnecting");
    } finally {
      page.connection.stop();
      await page.attempts.at(-1);
      assertEquals(page.environment.clock.pending, 0);
    }
  });
}

for (const traffic of ["heartbeat", "stale epoch", "Inbox fragment"] as const) {
  Deno.test(`${traffic} extends the probe deadline but cannot clear it without matching pong`, async () => {
    const page = probePage();
    using _timers = page.environment.clock.install();
    try {
      await page.connection.connect();
      const socket = page.sockets[0];
      page.welcome(socket);
      page.environment.goOnline();
      page.environment.advance(4000);
      if (traffic === "heartbeat") socket.receive({ t: "ping" });
      else if (traffic === "stale epoch") {
        page.connection.view({ selected: "tstv1-new", crumbs: [], rows: [] });
        socket.receive({ t: "harness", state: "connected", epoch: 0 });
      } else {
        socket.receive({
          t: "inbox.fragment",
          inboxCredit: 1,
          data: '{"t":"inbox.snapshot",',
          last: false,
        });
      }
      page.environment.advance(4999);
      assertEquals(socket.closes, 0);
      assertEquals(page.attempts.length, 1);
      assertEquals(socket.probes(), [{ t: "ping", id: 1 }]);
      page.environment.advance(1);
      assertEquals(socket.closes, 1, "only matching pong can clear a probe");
      assertEquals(page.attempts.length, 2);
      await page.attempts.at(-1);
    } finally {
      page.connection.stop();
      assertEquals(page.environment.clock.pending, 0);
    }
  });
}

Deno.test("hiding the page clears its probe and visibility return starts a fresh identity", async () => {
  const page = probePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const socket = page.sockets[0];
    page.welcome(socket);
    page.environment.goOnline();
    page.environment.advance(1000);
    page.environment.setVisibility("hidden");
    assertEquals(page.environment.clock.pending, 0);
    page.environment.goOnline();
    page.environment.changeNetwork();
    page.environment.showPage(true);
    page.environment.advance(60_000);
    assertEquals(socket.probes(), [{ t: "ping", id: 1 }]);
    assertEquals(socket.closes, 0);
    page.environment.setVisibility("visible");
    assertEquals(socket.probes().at(-1), { t: "ping", id: 2 });
    socket.receive({ t: "pong", id: 1 });
    assertEquals(page.environment.clock.pending, 2);
    socket.receive({ t: "pong", id: 2 });
    assertEquals(
      page.environment.clock.pending,
      1,
      "only silence watch remains",
    );
    page.environment.advance(5000);
    assertEquals(socket.closes, 0);
    assertEquals(page.statuses, ["connecting", "connected"]);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("retired attachment timers and stale socket pongs cannot affect a replacement probe", async () => {
  const page = probePage();
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const first = page.sockets[0];
    page.welcome(first);
    let staleTimer: (() => void) | undefined;
    const schedule = page.environment.setTimeout;
    page.environment.setTimeout = (run, ms) => {
      if (ms === probeTimeoutMs(fixtureRequestPolicy)) staleTimer = run;
      return schedule(run, ms);
    };
    page.environment.goOnline();
    const retiredTimeout = staleTimer!;
    const retiredMessage = first.onmessage!;
    await page.connection.connect();
    assertEquals(first.closes, 1);
    const second = page.sockets[1];
    page.welcome(second);
    page.environment.goOnline();
    assertEquals(second.probes(), [{ t: "ping", id: 2 }]);
    retiredTimeout();
    retiredMessage({ data: JSON.stringify({ t: "pong", id: 2 }) });
    assertEquals(second.closes, 0);
    assertEquals(page.attempts.length, 2);
    page.environment.advance(5000);
    assertEquals(second.closes, 1);
    assertEquals(page.attempts.length, 3);
    await page.attempts.at(-1);
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

Deno.test("older server skips transition probes and retains the ordinary silence watch", async () => {
  const page = probePage(false);
  using _timers = page.environment.clock.install();
  try {
    await page.connection.connect();
    const socket = page.sockets[0];
    page.welcome(socket);
    page.environment.goOnline();
    page.environment.changeNetwork();
    page.environment.showPage(true);
    page.environment.setVisibility("hidden");
    page.environment.setVisibility("visible");
    page.environment.advance(5000);
    assertEquals(socket.probes(), []);
    assertEquals(socket.closes, 0);
    assertEquals(page.statuses, ["connecting", "connected"]);
    assertEquals(page.environment.clock.pending, 1);
    page.environment.advance(fixtureRequestPolicy.silencems - 5000);
    assertEquals(socket.closes, 1, "legacy silence recovery remains active");
    assertEquals(page.statuses.at(-1), "reconnecting");
  } finally {
    page.connection.stop();
    assertEquals(page.environment.clock.pending, 0);
  }
});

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
    "inbox.entities",
    "load.chunk",
    "sessions.changed",
  ] as const;
  for (const t of selfFenced) {
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 1 }, epochs), false, t);
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 2 }, epochs), false, t);
  }
  for (const t of ["view.ready"] as const) {
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 2 }, epochs), true, t);
    assertEquals(shouldDropStaleEpochFrame({ t, epoch: 3 }, epochs), false, t);
  }
  for (const t of ["inbox.snapshot"] as const) {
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
