// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequestPolicy,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";
import { SidecarConnection } from "../connection.ts";
import { ReloadRefused } from "../reload.ts";
import type { ServerContinuity } from "../server-continuity.ts";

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

Deno.test("a directory invalidation survives a newer selection in that directory", async () => {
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
    receive({ t: "harness", state: "reconnecting", epoch });
    receive(changed);
    assertEquals(frames, [changed]);
  } finally {
    connection.stop();
  }
});
