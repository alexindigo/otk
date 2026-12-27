// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import {
  manualEnvironment,
  MemoryStorage,
} from "../../../tests/support/manual-environment.ts";
import {
  browserStorage,
  onBrowserStorageUnavailable,
  type StorageEnvironment,
  tryStorageOperation,
} from "../browser-storage.ts";
import { afterDelay, createLiveClock, observeTime } from "../clock.ts";
import { browserEnvironment } from "../environment.ts";
import { requestStorage, SidecarConnection } from "../connection.ts";
import type { ServerContinuity } from "../server-continuity.ts";
import { READY_ROW_PAUSE_MS, readyRowPause } from "../shell-navigation.ts";
import { transcriptClock } from "../transcripts.ts";

Deno.test("browserEnvironment is one page instance that resolves globals at each use", () => {
  const page = browserEnvironment();
  assertStrictEquals(browserEnvironment(), page);
  const clock = new ManualClock();
  using _timers = clock.install();
  const fired: string[] = [];
  page.setTimeout(() => fired.push("once"), 5);
  const cancelled = page.setTimeout(() => fired.push("cancelled"), 5);
  page.clearTimeout(cancelled);
  const tick = page.setInterval(() => fired.push("tick"), 3);
  clock.advanceTo(6);
  assertEquals(fired, ["tick", "once", "tick"]);
  page.clearInterval(tick);
  assertEquals(clock.pending, 0);
  // Deno has no document: no page visibility and no page storage.
  assertEquals(page.lifecycle.visibility(), undefined);
  assertEquals(page.storage.inPage(), false);
  const online: number[] = [];
  const release = page.lifecycle.onOnline(() => online.push(1));
  globalThis.dispatchEvent(new Event("online"));
  release();
  globalThis.dispatchEvent(new Event("online"));
  assertEquals(online, [1]);
});

Deno.test("manualEnvironment moves only when told, and its storage survives recreation", () => {
  const env = manualEnvironment({ now: 1000 });
  const fired: string[] = [];
  env.setTimeout(() => fired.push(`once@${env.now()}`), 50);
  const tick = env.setInterval(() => fired.push(`tick@${env.now()}`), 40);
  assertEquals(fired, []);
  env.advance(100);
  assertEquals(fired, ["tick@1040", "once@1050", "tick@1080"]);
  assertEquals(env.now(), 1100);
  env.clearInterval(tick);
  assertEquals(env.clock.pending, 0);

  const seen: string[] = [];
  const controller = new AbortController();
  env.lifecycle.onVisibilityChange(
    () => seen.push(env.lifecycle.visibility()!),
    { signal: controller.signal },
  );
  const stopOnline = env.lifecycle.onOnline(() => seen.push("online"));
  env.lifecycle.onPageExit((event) => {
    seen.push("exit");
    event.preventDefault();
  });
  env.setVisibility("hidden");
  env.setVisibility("hidden");
  env.goOnline();
  controller.abort();
  stopOnline();
  env.setVisibility("visible");
  env.goOnline();
  assert(env.exitPage().defaultPrevented);
  assertEquals(seen, ["hidden", "online", "exit"]);

  env.areas.sessionStorage.setItem("kept", "yes");
  const reloaded = manualEnvironment({ areas: env.areas });
  assertEquals(reloaded.now(), 0);
  assertEquals(
    reloaded.storage.area("sessionStorage")?.getItem("kept"),
    "yes",
  );
  assertEquals(
    browserStorage("localStorage", reloaded),
    env.areas.localStorage,
  );
});

Deno.test("clock cadences are shared within one environment and never across", () => {
  const first = manualEnvironment(), second = manualEnvironment();
  const a: number[] = [], b: number[] = [], c: number[] = [];
  const leaveA = observeTime(1000, (now) => a.push(now), first);
  const leaveB = observeTime(1000, (now) => b.push(now), first);
  const leaveC = observeTime(1000, (now) => c.push(now), second);
  assertEquals([first.clock.pending, second.clock.pending], [1, 1]);
  first.advance(2000);
  assertEquals([a, b, c], [[1000, 2000], [1000, 2000], []]);
  leaveA();
  leaveB();
  assertEquals(first.clock.pending, 0);
  second.advance(1000);
  assertEquals(c, [1000]);
  leaveC();

  const live: number[] = [];
  const owner = createLiveClock((now) => live.push(now), second);
  const release = owner.retain();
  second.advance(1000);
  assertEquals(live, [1000, 2000]);
  release();
  assertEquals(second.clock.pending, 0);

  const ran: string[] = [];
  afterDelay(10, () => ran.push("kept"), first);
  const cancel = afterDelay(10, () => ran.push("cancelled"), first);
  cancel();
  first.advance(10);
  assertEquals(ran, ["kept"]);
});

Deno.test("the first storage loss is reported per environment", () => {
  const blocked: StorageEnvironment = {
    storage: {
      area() {
        throw new DOMException("denied", "SecurityError");
      },
      inPage: () => true,
    },
  };
  const healthy = manualEnvironment();
  const lost: string[] = [];
  onBrowserStorageUnavailable((area) => lost.push(`blocked:${area}`), blocked);
  onBrowserStorageUnavailable((area) => lost.push(`healthy:${area}`), healthy);
  assertEquals(browserStorage("sessionStorage", blocked), null);
  assertEquals(browserStorage("localStorage", blocked), null);
  assertEquals(lost, ["blocked:sessionStorage"]);
  // A late observer still learns the first loss of its own environment.
  onBrowserStorageUnavailable((area) => lost.push(`late:${area}`), blocked);
  assertEquals(lost, ["blocked:sessionStorage", "late:sessionStorage"]);
  assertEquals(
    tryStorageOperation(
      () => {
        throw new Error("quota");
      },
      "localStorage",
      healthy,
    ),
    undefined,
  );
  assertEquals(lost.at(-1), "healthy:localStorage");

  // Outside a page a missing area is not a loss.
  const absent: StorageEnvironment = {
    storage: { area: () => undefined, inPage: () => false },
  };
  const none: string[] = [];
  onBrowserStorageUnavailable((area) => none.push(area), absent);
  assertEquals(browserStorage("localStorage", absent), null);
  assertEquals(none, []);
});

Deno.test("request storage keeps the resume index in the environment's session area", () => {
  const env = manualEnvironment();
  const stored = requestStorage("http://example.test/", env)!;
  assertEquals(stored.load(), undefined);
  stored.save({ resume: ["one"] } as never);
  assertEquals(
    env.areas.sessionStorage.getItem("otk.requests.v1:http://example.test/"),
    JSON.stringify({ resume: ["one"] }),
  );
  const reloaded = manualEnvironment({ areas: env.areas });
  assertEquals(requestStorage("http://example.test/", reloaded)!.load(), {
    resume: ["one"],
  });
  assertEquals(
    requestStorage("http://example.test/", {
      ...env,
      storage: { area: () => new MemoryStorage(), inPage: () => false },
    }),
    undefined,
  );
});

Deno.test("the ready-row pause and the transcript collection clock run on the environment", async () => {
  const env = manualEnvironment();
  let ready = false;
  const pause = readyRowPause(env).then(() => ready = true);
  env.advance(READY_ROW_PAUSE_MS - 1);
  await Promise.resolve();
  assertEquals(ready, false);
  env.advance(1);
  await pause;
  assertEquals(ready, true);

  const clock = transcriptClock(env);
  const start = clock.now();
  const fired: number[] = [];
  clock.set(() => fired.push(clock.now()), 25);
  const dropped = clock.set(() => fired.push(-1), 25);
  clock.clear(dropped);
  env.advance(30);
  assertEquals(fired, [start + 25]);
  assertEquals(clock.now(), start + 30);
});

Deno.test("connection outage checks run on the environment's clock and page lifecycle", async () => {
  const env = manualEnvironment({ now: 5000 });
  let state: ServerContinuity | undefined;
  let calls = 0;
  let waiting = Promise.withResolvers<void>();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    continuity(next) {
      state = next;
      if (next.outage?.check.kind === "waiting") waiting.resolve();
    },
    frame() {},
  }, {
    graceMs: 10,
    environment: env,
    fetcher: () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 503 }));
    },
  });
  try {
    env.advance(9);
    assertEquals(state?.outage, undefined);
    env.advance(1);
    assertEquals(state?.outage?.check, {
      kind: "waiting",
      nextCheckAt: 6010,
      waitMs: 1000,
      attempts: 0,
    });
    // The page coming online checks at once, without waiting for the clock.
    waiting = Promise.withResolvers<void>();
    env.goOnline();
    assertEquals(calls, 1);
    await waiting.promise;
    assertEquals(state?.outage?.check.attempts, 1);
    // Hiding does not check; becoming visible again does.
    waiting = Promise.withResolvers<void>();
    env.setVisibility("hidden");
    assertEquals(calls, 1);
    env.setVisibility("visible");
    assertEquals(calls, 2);
    await waiting.promise;
    // And the backoff deadline itself is the environment's.
    waiting = Promise.withResolvers<void>();
    env.advance(3999);
    assertEquals(calls, 2);
    env.advance(1);
    assertEquals(calls, 3);
    await waiting.promise;
  } finally {
    connection.stop();
  }
});
