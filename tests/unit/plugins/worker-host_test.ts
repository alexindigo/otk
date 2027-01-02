// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import {
  approveUserPlugin,
  PluginCatalog,
} from "../../../core/plugins/catalog.ts";
import {
  type PluginAuthority,
  type PluginClock,
  PluginHost,
  type PluginStatus,
  type PluginWorker,
  redactDiagnostic,
  restartDelay,
} from "../../../core/plugins/host.ts";
import { validateManifest } from "../../../core/plugins/manifest.ts";
import {
  type HostMessage,
  validateRpc,
  validateSessionValue,
  validWorkerMessage,
  workerPermissions,
} from "../../../core/plugins/rpc.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { fixtureManifest, writePlugin } from "./fixtures.ts";

class Clock implements PluginClock {
  time = 0;
  sequence = 0;
  timers = new Map<number, { at: number; fn(): void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): number {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }
  clearTimeout(id: number): void {
    this.timers.delete(id);
  }
  advance(ms: number): void {
    const end = this.time + ms;
    while (true) {
      const next = [...this.timers].filter(([, timer]) =>
        timer.at <= end
      ).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) {
        break;
      }
      this.time = next[1].at;
      this.timers.delete(next[0]);
      next[1].fn();
    }
    this.time = end;
  }
}
class FakeWorker extends EventTarget implements PluginWorker {
  onmessage: Worker["onmessage"] = null;
  onerror: Worker["onerror"] = null;
  onmessageerror: Worker["onmessageerror"] = null;
  messages: HostMessage[] = [];
  terminated = false;
  pong = true;
  complete = true;
  deactivate = true;
  postMessage(message: HostMessage): void {
    this.messages.push(message);
    if (message.type === "init") {
      queueMicrotask(() => this.send({ type: "ready" }));
    }
    if (message.type === "deactivate" && this.deactivate) {
      queueMicrotask(() => this.send({ type: "deactivated" }));
    }
    if (message.type === "ping" && this.pong) {
      queueMicrotask(() => this.send({ type: "pong", id: message.id }));
    }
    if (message.type === "event" && this.complete) {
      queueMicrotask(() =>
        this.send({ type: "done", id: message.id, ok: true })
      );
    }
  }
  send(value: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: value }));
  }
  terminate(): void {
    this.terminated = true;
  }
}
async function requestFixture(
  rpc: NonNullable<ConstructorParameters<typeof PluginHost>[0]["rpc"]> = () =>
    undefined,
) {
  const state = await tempDir("plugin-requests-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const catalog = new PluginCatalog(state, builtins), clock = new Clock();
  const workers: FakeWorker[] = [], observer = statusObserver();
  const host = new PluginHost({
    catalog,
    clock,
    ...observer,
    rpc,
    workerFactory() {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  const entry = (await catalog.discover())[0];
  await host.start(entry);
  await observer.next("ready");
  return {
    host,
    clock,
    workers,
    observer,
    entry,
    async [Symbol.asyncDispose]() {
      await host.close();
      assertEquals(clock.timers.size, 0);
    },
  };
}
function requestMessages(worker: FakeWorker) {
  return worker.messages.filter((message) => message.type === "request");
}
function statusObserver(): {
  changed(status: PluginStatus): void;
  next(status: PluginStatus["status"]): Promise<void>;
} {
  let latest: PluginStatus | undefined;
  const watchers: { status: PluginStatus["status"]; resolve(): void }[] = [];
  return {
    changed(status) {
      latest = status;
      for (const watcher of watchers.splice(0)) {
        if (watcher.status === status.status) watcher.resolve();
        else watchers.push(watcher);
      }
    },
    next(status) {
      if (latest?.status === status) return Promise.resolve();
      return bounded(
        `plugin status ${status}`,
        new Promise<void>((resolve) => watchers.push({ status, resolve })),
      );
    },
  };
}

Deno.test("RPC boundary rejects malformed envelopes and undeclared capabilities", () => {
  const manifest = validateManifest(fixtureManifest(), "example");
  assert(validWorkerMessage({ type: "ready" }));
  assert(
    !validWorkerMessage({
      type: "rpc",
      id: "spoof",
      operation: "sessionData.get",
      args: [],
    }),
  );
  assert(
    !validWorkerMessage({ type: "rpc", id: 1, operation: "unknown", args: [] }),
  );
  assert(!validWorkerMessage(null));
  assert(!validWorkerMessage({ type: "probe-result", positive: true }));
  assert(validWorkerMessage({ type: "response", id: 1, ok: true, value: 1 }));
  assert(
    validWorkerMessage({
      type: "response",
      id: 1,
      ok: false,
      error: "real error",
    }),
  );
  assert(!validWorkerMessage({ type: "response", id: 1, ok: false }));
  assert(
    !validWorkerMessage({
      type: "response",
      id: 1,
      ok: false,
      error: "x".repeat(1001),
    }),
  );
  assert(
    !validWorkerMessage({
      type: "rpc",
      id: 1,
      callbackID: 2,
      requestID: 3,
      operation: "data.get",
      args: [],
    }),
  );
  validateSessionValue({ a: true });
  assertThrows(() => validateSessionValue(undefined), TypeError);
  assertThrows(() => validateSessionValue("x".repeat(16 * 1024)), TypeError);
  validateRpc("sessionData.get", ["s"], manifest);
  validateRpc("sessionData.set", ["s", {}, { expectedRevision: 0 }], manifest);
  validateRpc(
    "controls.setTooltipMeta",
    ["watch", "s", { lastPingAt: 1 }],
    manifest,
  );
  validateRpc("diagnostics.warn", ["hello"], manifest);
  validateRpc("data.get", [{ kind: "global" }, "k"], manifest);
  validateRpc("data.set", [{ kind: "project", projectKey: "/p" }, "k", 1, {
    expectedRevision: 0,
  }], manifest);
  validateRpc("data.delete", [{ kind: "global" }, "k", undefined], manifest);
  validateRpc(
    "data.list",
    [{ kind: "global" }, undefined, undefined],
    manifest,
  );
  validateRpc(
    "data.batch",
    [{ kind: "global" }, [{ op: "delete", key: "k" }]],
    manifest,
  );
  for (
    const [operation, args] of [
      ["data.get", [{ kind: "project", projectKey: "" }, "k"]],
      ["data.get", [{ kind: "global", projectKey: "spoof" }, "k"]],
      ["data.get", [{ kind: "global" }, ""]],
      ["data.get", [{ kind: "global" }, "nul\0"]],
      ["data.set", [{ kind: "global" }, "k", undefined, undefined]],
      ["data.set", [{ kind: "global" }, "k", 1, { expectedRevision: -1 }]],
      ["data.delete", [{ kind: "global" }, "k", { unknown: true }]],
      ["data.list", [{ kind: "global" }, "", 501]],
      ["data.batch", [{ kind: "global" }, "not-array"]],
    ] as const
  ) {
    assertThrows(() => validateRpc(operation, [...args], manifest), TypeError);
  }
  validateRpc("actions.commitStopDecision", [{
    sessionID: "s",
    occurrenceToken: "t",
    statePatch: {},
    expectedRevision: 0,
    prompt: { text: "hello" },
  }], manifest);
  for (const args of [[], [""], [1]]) {
    assertThrows(() => validateRpc("sessionData.get", args, manifest));
  }
  assertThrows(() =>
    validateRpc("controls.setTooltipMeta", ["other", "s", null], manifest)
  );
  assertThrows(() =>
    validateRpc(
      "sessionData.set",
      ["s", {}, { expectedRevision: -1 }],
      manifest,
    )
  );
  manifest.capabilities.sendPrompt = false;
  assertThrows(() =>
    validateRpc("actions.commitStopDecision", [{
      sessionID: "s",
      occurrenceToken: "t",
      statePatch: {},
      expectedRevision: 0,
      prompt: { text: "hello" },
    }], manifest)
  );
  assertEquals(restartDelay(0), 5000);
  assertEquals(restartDelay(1), 10_000);
  assertEquals(restartDelay(2), 20_000);
  assertEquals(restartDelay(100), 300_000);
  assertEquals(
    redactDiagnostic("token=secret\n/path/file"),
    "[redacted] [path]",
  );
  assertEquals(redactDiagnostic("x".repeat(500)).length, 256);
  assertEquals(workerPermissions(["/entry", "/plugin"]), {
    net: false,
    env: false,
    run: false,
    ffi: false,
    sys: false,
    write: false,
    import: false,
    read: ["/entry", "/plugin"],
  });
});

test("requests serialize FIFO independently of supervision, starting each timeout only on dequeue", async () => {
  await using f = await requestFixture();
  const worker = f.workers[0];
  const first = f.host.request("builtin", "example", "panel", "first", 1, {
    timeoutMs: 100,
  });
  const second = f.host.request("builtin", "example", "render", "second", 2, {
    timeoutMs: 10,
  });
  assertEquals(requestMessages(worker).map((message) => message.name), [
    "first",
  ]);
  await f.host.dispatch("builtin", "example", "session.settled", {}, "s");
  f.clock.advance(90);
  worker.send({
    type: "response",
    id: requestMessages(worker)[0].id,
    ok: true,
    value: "one",
  });
  assertEquals(await first, "one");
  assertEquals(requestMessages(worker).map((message) => message.name), [
    "first",
    "second",
  ]);
  f.clock.advance(9);
  worker.send({
    type: "response",
    id: requestMessages(worker)[1].id,
    ok: true,
    value: "two",
  });
  assertEquals(await second, "two");
  assertEquals(f.host.statuses()[0].status, "ready");
});

test("request kind defaults use independent deadlines and nested RPC never arms supervision silence", async () => {
  const gate = Promise.withResolvers<void>();
  await using f = await requestFixture(() => gate.promise);
  const worker = f.workers[0];
  for (
    const [kind, timeoutMs] of [["render", 5_000], ["panel", 30_000], [
      "tool",
      600_000,
    ]] as const
  ) {
    const work = f.host.request("builtin", "example", kind, "echo", null);
    const request = requestMessages(worker).at(-1)!;
    assert(
      [...f.clock.timers.values()].some((timer) =>
        timer.at === f.clock.now() + timeoutMs
      ),
    );
    if (kind === "tool") {
      worker.send({
        type: "rpc",
        id: 100,
        requestID: request.id,
        operation: "data.get",
        args: [{ kind: "global" }, "k"],
      });
      f.clock.advance(20_000);
      assertEquals(f.host.statuses()[0].status, "ready");
      gate.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    worker.send({ type: "response", id: request.id, ok: true, value: kind });
    assertEquals(await work, kind);
  }
});

test("queued and in-flight abort advance immediately and fence late and already-waiting request RPCs", async () => {
  const entered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const effects: string[] = [];
  await using f = await requestFixture(async (_method, _args, authority) => {
    entered.resolve();
    await gate.promise;
    if (authority.current()) effects.push("effect");
  });
  const worker = f.workers[0],
    inFlight = new AbortController(),
    queued = new AbortController();
  const first = f.host.request("builtin", "example", "panel", "first", null, {
    signal: inFlight.signal,
  });
  const rejectedFirst = assertRejects(() => first, DOMException, "aborted");
  const second = f.host.request("builtin", "example", "tool", "second", null, {
    signal: queued.signal,
  });
  const rejectedSecond = assertRejects(() => second, DOMException, "aborted");
  const third = f.host.request("builtin", "example", "render", "third", null);
  queued.abort();
  await rejectedSecond;
  assertEquals(requestMessages(worker).length, 1);
  const id = requestMessages(worker)[0].id;
  worker.send({
    type: "rpc",
    id: 100,
    requestID: id,
    operation: "data.get",
    args: [{ kind: "global" }, "k"],
  });
  await entered.promise;
  inFlight.abort();
  await rejectedFirst;
  assertEquals(requestMessages(worker).map((message) => message.name), [
    "first",
    "third",
  ]);
  gate.resolve();
  await Promise.resolve();
  worker.send({
    type: "rpc",
    id: 101,
    requestID: id,
    operation: "data.set",
    args: [{ kind: "global" }, "k", 1, undefined],
  });
  assertEquals(effects, []);
  assertEquals(
    worker.messages.find((message) =>
      message.type === "reply" && message.id === 101
    ),
    {
      type: "reply",
      id: 101,
      ok: false,
      value: "Plugin request cancelled or timed out",
    },
  );
  worker.send({ type: "response", id, ok: true, value: "discard" });
  worker.send({
    type: "rpc",
    id: 102,
    requestID: id,
    operation: "data.get",
    args: [{ kind: "global" }, "k"],
  });
  assertEquals(
    worker.messages.find((message) =>
      message.type === "reply" && message.id === 102
    ),
    {
      type: "reply",
      id: 102,
      ok: false,
      value: "Plugin request cancelled or timed out",
    },
  );
  assertEquals(effects, []);
  worker.send({
    type: "response",
    id: requestMessages(worker)[1].id,
    ok: true,
    value: "third",
  });
  assertEquals(await third, "third");
  const aborted = AbortSignal.abort();
  const error = await assertRejects(() =>
    f.host.request("builtin", "example", "panel", "never", null, {
      signal: aborted,
    })
  );
  assert(error instanceof DOMException);
  assertEquals(error.name, "AbortError");
});

test("non-restarting timeouts free the lane, reject late RPCs, and retirement rejects all pending requests", async () => {
  let calls = 0;
  await using f = await requestFixture(() => {
    calls++;
  });
  const worker = f.workers[0];
  const first = f.host.request("builtin", "example", "panel", "slow", null, {
    timeoutMs: 5,
  });
  const timedOut = assertRejects(
    () => first,
    Error,
    "Plugin request timed out",
  );
  const second = f.host.request("builtin", "example", "tool", "next", null);
  const retired = assertRejects(() => second, Error, "retired");
  f.clock.advance(5);
  await timedOut;
  assertEquals(requestMessages(worker).map((message) => message.name), [
    "slow",
    "next",
  ]);
  worker.send({
    type: "rpc",
    id: 9,
    requestID: requestMessages(worker)[0].id,
    operation: "data.get",
    args: [{ kind: "global" }, "k"],
  });
  assertEquals(calls, 0);
  const queued = Array.from(
    { length: 32 },
    (_, i) => f.host.request("builtin", "example", "panel", String(i), null),
  );
  const rejected = queued.map((work) =>
    assertRejects(() => work, Error, "retired")
  );
  await assertRejects(
    () => f.host.request("builtin", "example", "panel", "overflow", null),
    Error,
    "queue is full",
  );
  await f.host.stop("builtin", "example");
  await retired;
  await Promise.all(rejected);
  assert(worker.terminated);
});

test("render timeout immediately restarts without crash backoff, memoizes only 64 failures and resets on digest/policy change", async () => {
  await using f = await requestFixture();
  for (let i = 0; i < 65; i++) {
    const worker = f.workers.at(-1)!;
    const work = f.host.request("builtin", "example", "render", "hang", i, {
      timeoutMs: 1,
      restartOnTimeout: true,
      failureKey: String(i),
    });
    const rejected = assertRejects(() => work, Error, "timed out");
    const queued = f.host.request(
      "builtin",
      "example",
      "panel",
      "queued",
      null,
    );
    const retired = assertRejects(() => queued, Error, "retired");
    f.clock.advance(1);
    await rejected;
    await retired;
    assert(worker.terminated);
    await f.observer.next("ready");
    assertEquals(f.workers.length, i + 2);
  }
  await assertRejects(
    () =>
      f.host.request("builtin", "example", "render", "hang", null, {
        failureKey: "64",
      }),
    Error,
    "previously timed out",
  );
  const evicted = f.host.request("builtin", "example", "render", "ok", null, {
    failureKey: "0",
  });
  const worker = f.workers.at(-1)!;
  worker.send({
    type: "response",
    id: requestMessages(worker).at(-1)!.id,
    ok: true,
    value: "evicted",
  });
  assertEquals(await evicted, "evicted");
  await Deno.writeTextFile(
    join(f.entry.directory, "changed.txt"),
    "new digest",
  );
  worker.onmessageerror?.(new MessageEvent("messageerror"));
  assertEquals(f.host.statuses()[0].retryAt, f.clock.now() + 5000);
  f.clock.advance(5000);
  await f.observer.next("ready");
  const fresh = f.host.request("builtin", "example", "render", "ok", null, {
    failureKey: "64",
  });
  f.workers.at(-1)!.send({
    type: "response",
    id: requestMessages(f.workers.at(-1)!).at(-1)!.id,
    ok: true,
  });
  await fresh;
  await f.host.stop("builtin", "example");
  await f.host.start(f.entry);
  await f.observer.next("ready");
  assertEquals(f.host.statuses()[0].status, "ready");
});

test("real Worker routes all request kinds, preserves bounded errors and duplicate/unsubscribe contracts without crashing", async () => {
  const state = await tempDir("plugin-real-requests-"),
    builtins = join(state, "builtins");
  await writePlugin(
    builtins,
    "example",
    `
    export function activate(ctx) {
      const echo = input => input;
      const remove = ctx.renderers.register("removed", echo);
      remove(); remove();
      const release = ctx.renderers.register("retained", echo);
      release();
      ctx.renderers.register("retained", echo);
      release();
      ctx.renderers.register("echo", input => ({ kind: "render", input }));
      ctx.panel.handle("echo", input => ({ kind: "panel", input }));
      ctx.tools.register("echo", async (input, context) => {
        await Promise.resolve();
        await ctx.data.global.get("nested");
        return { kind: "tool", input, context };
      });
      ctx.panel.handle("error", () => { throw new Error("specific " + "x".repeat(1100)); });
      ctx.panel.handle("string-error", () => { throw "plain failure"; });
      ctx.panel.handle("object-error", () => { throw { message: "object failure" }; });
      let duplicates = 0;
      for (const register of [ctx.renderers.register, ctx.panel.handle, ctx.tools.register]) {
        try { register("echo", () => {}); } catch { duplicates++; }
      }
      if (duplicates !== 3) throw new Error("Duplicate handlers accepted");
    }
  `,
  );
  const catalog = new PluginCatalog(state, builtins),
    observer = statusObserver();
  const requestIDs: (number | undefined)[] = [];
  const host = new PluginHost({
    catalog,
    ...observer,
    rpc: () => null,
    workerFactory(url, options) {
      const worker = new Worker(url, options);
      worker.addEventListener("message", ({ data }) => {
        if (data.type === "rpc") requestIDs.push(data.requestID);
      });
      return worker;
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    for (const kind of ["render", "panel", "tool"] as const) {
      assertEquals(
        await host.request(
          "builtin",
          "example",
          kind,
          "echo",
          kind === "tool"
            ? {
              args: { n: 1 },
              context: { taskID: "task-1", directory: "/project" },
            }
            : { n: 1 },
        ),
        {
          kind,
          input: { n: 1 },
          ...(kind === "tool"
            ? { context: { taskID: "task-1", directory: "/project" } }
            : {}),
        },
      );
    }
    assertEquals(requestIDs.length, 1);
    assert(requestIDs[0] !== undefined);
    assertEquals(
      await host.request(
        "builtin",
        "example",
        "render",
        "retained",
        "registered",
      ),
      "registered",
    );
    const error = await assertRejects(
      () => host.request("builtin", "example", "panel", "error", null),
      Error,
      "specific ",
    );
    assertEquals(error.message.length, 1000);
    await assertRejects(
      () => host.request("builtin", "example", "panel", "string-error", null),
      Error,
      "plain failure",
    );
    await assertRejects(
      () => host.request("builtin", "example", "panel", "object-error", null),
      Error,
      "object failure",
    );
    await assertRejects(
      () => host.request("builtin", "example", "render", "removed", null),
      Error,
      "Handler not registered",
    );
    assertEquals(
      await host.request("builtin", "example", "panel", "echo", "alive"),
      { kind: "panel", input: "alive" },
    );
    assertEquals(host.statuses()[0].status, "ready");
  } finally {
    await host.close();
  }
});

Deno.test("data RPC rejects unpaired surrogates in every identifier path", () => {
  const manifest = validateManifest(fixtureManifest(), "example");
  function check(scope: unknown, key: string, accepted: boolean): void {
    const calls = [
      ["data.get", [scope, key]],
      ["data.set", [scope, key, 1, undefined]],
      ["data.delete", [scope, key, undefined]],
      ["data.list", [scope, key, undefined]],
      ["data.batch", [scope, [{ op: "set", key, value: 1 }]]],
      ["data.batch", [scope, [{ op: "delete", key }]]],
    ] as const;
    for (const [operation, args] of calls) {
      if (accepted) validateRpc(operation, [...args], manifest);
      else {assertThrows(() =>
          validateRpc(operation, [...args], manifest), TypeError);}
    }
  }
  for (const malformed of ["\uD800", "\uDC00", "x\uD800x", "\uDC00\uD800"]) {
    check({ kind: "global" }, malformed, false);
    check({ kind: "project", projectKey: "/valid" }, malformed, false);
    check({ kind: "project", projectKey: malformed }, "valid", false);
    check({ kind: "task", taskID: malformed }, "valid", false);
  }
  for (const valid of ["\uFFFD", "\uD83D\uDE80"]) {
    check({ kind: "global" }, valid, true);
    check({ kind: "project", projectKey: valid }, valid, true);
    check({ kind: "task", taskID: valid }, valid, true);
  }
  for (const taskID of ["", "x".repeat(513), "bad\0id"]) {
    check({ kind: "task", taskID }, "valid", false);
  }
});

test("request error formatting safely handles unprintable thrown values without retiring the Worker", async () => {
  const state = await tempDir("plugin-unprintable-errors-"),
    builtins = join(state, "builtins");
  await writePlugin(
    builtins,
    "example",
    `
    export function activate(ctx) {
      ctx.panel.handle("null-prototype", () => { throw Object.create(null); });
      ctx.panel.handle("throwing-getter", () => {
        throw Object.defineProperty({}, "message", { get() { throw new Error("unreadable"); } });
      });
      ctx.panel.handle("throwing-string", () => {
        throw { message: { toString() { throw new Error("unprintable"); } } };
      });
      ctx.panel.handle("echo", input => input);
    }
  `,
  );
  const catalog = new PluginCatalog(state, builtins),
    observer = statusObserver();
  const responses: { ok: boolean; error?: string }[] = [];
  const host = new PluginHost({
    catalog,
    ...observer,
    rpc() {},
    workerFactory(url, options) {
      const worker = new Worker(url, options);
      worker.addEventListener("message", ({ data }) => {
        if (data.type === "response") responses.push(data);
      });
      return worker;
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    for (
      const name of ["null-prototype", "throwing-getter", "throwing-string"]
    ) {
      await assertRejects(
        () =>
          host.request("builtin", "example", "panel", name, null, {
            timeoutMs: 1000,
          }),
        Error,
        "Plugin request failed",
      );
      assertEquals(responses.at(-1)?.ok, false);
      assertEquals(responses.at(-1)?.error, "Plugin request failed");
      assertEquals(host.statuses()[0].status, "ready");
    }
    assertEquals(
      await host.request("builtin", "example", "panel", "echo", "still alive"),
      "still alive",
    );
  } finally {
    await host.close();
  }
});

test("real Worker cannot read env, network, outside files, write, run, sys, ffi or outside imports", async () => {
  const state = await tempDir("plugin-worker-");
  const builtins = join(state, "builtins");
  const outside = join(state, "secret.mjs");
  await Deno.writeTextFile(outside, "export const marker = 'leaked'");
  await writePlugin(
    builtins,
    "example",
    `
    async function denied(fn) {
      try { await fn(); return false; } catch (error) {
        return error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied;
      }
    }
    async function importDenied(url) {
      try { await import(url); return false; } catch (error) {
        return error instanceof Deno.errors.PermissionDenied ||
          error instanceof Deno.errors.NotCapable ||
          error instanceof TypeError && error.message.includes("Requires read access");
      }
    }
    export async function activate(ctx) {
      const unsubscribe = ctx.hooks.on("session.settled", () => { throw new Error("Unsubscribed hook ran"); });
      const cancelTimeout = ctx.timers.setTimeout(() => { throw new Error("Canceled timeout ran"); }, 0);
      const cancelInterval = ctx.timers.setInterval(() => { throw new Error("Canceled interval ran"); }, 0);
      unsubscribe(); unsubscribe();
      cancelTimeout(); cancelTimeout();
      cancelInterval(); cancelInterval();
      const result = {
        disposers: typeof unsubscribe === "function" && typeof cancelTimeout === "function" && typeof cancelInterval === "function",
        frozen: Object.isFrozen(ctx) && Object.isFrozen(ctx.hooks) && Object.isFrozen(ctx.sessionData),
        env: await denied(() => Deno.env.get("HOME")),
        net: await denied(() => fetch("http://127.0.0.1:45678")),
        read: await denied(() => Deno.readTextFile(${JSON.stringify(outside)})),
        write: await denied(() => Deno.writeTextFile(${
      JSON.stringify(join(state, "forbidden"))
    }, "x")),
        run: await denied(() => new Deno.Command("/bin/true").output()),
        sys: await denied(() => Deno.systemMemoryInfo()),
        ffi: await denied(() => Deno.dlopen("/not-a-library", {})),
        outsideImport: await importDenied(${
      JSON.stringify(toFileUrl(outside).href)
    }),
        insideImport: (await import("./inside.mjs")).marker === "ok",
      };
      await ctx.sessionData.set("result", result);
      ctx.hooks.on("session.settled", async event => {
        await Promise.resolve();
        await ctx.sessionData.set(event.sessionID, event.order);
      });
      ctx.register(() => {});
      ctx.timers.setTimeout(() => {}, 1);
      ctx.timers.setInterval(() => {}, 100000);
    }
  `,
  );
  await Deno.writeTextFile(
    join(builtins, "example", "inside.mjs"),
    'export const marker = "ok"',
  );
  const catalog = new PluginCatalog(state, builtins),
    observer = statusObserver();
  const seen: unknown[][] = [];
  const callbackIDs: (number | undefined)[] = [];
  const host = new PluginHost({
    catalog,
    ...observer,
    workerFactory(url, options) {
      const worker = new Worker(url, options);
      worker.addEventListener("message", ({ data }) => {
        if (data.type === "rpc") callbackIDs.push(data.callbackID);
      });
      return worker;
    },
    rpc(method, args, authority) {
      assert(authority.current());
      assertEquals(authority.pluginId, "example");
      seen.push([method, ...args]);
      return { ok: true, revision: 1 };
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    const result = seen[0][2] as Record<string, boolean>;
    assertEquals(Object.keys(result).length, 11);
    assert(Object.values(result).every(Boolean), JSON.stringify(result));
    await Promise.all([
      host.dispatch("builtin", "example", "session.settled", {
        sessionID: "s",
        order: 1,
      }, "s"),
      host.dispatch("builtin", "example", "session.settled", {
        sessionID: "s",
        order: 2,
      }, "s"),
    ]);
    assertEquals(seen.slice(1).map((args) => args[2]), [1, 2]);
    assertEquals(callbackIDs[0], undefined); // Activation is a separate scope.
    assert(callbackIDs[1] !== undefined);
    assert(callbackIDs[2] !== undefined);
    assert(callbackIDs[1] !== callbackIDs[2]);
  } finally {
    await host.close();
  }
  assertEquals(host.statuses(), []);
  await assertRejects(() => host.start({} as never), Error, "closed");
});

test("Worker warnings reach the redacted host diagnostic sink and bounded history", async () => {
  const state = await tempDir("plugin-warnings-");
  const builtins = join(state, "builtins");
  await writePlugin(builtins);
  const catalog = new PluginCatalog(state, builtins);
  const worker = new FakeWorker(), observer = statusObserver();
  const diagnostics: string[] = [];
  const options = {
    catalog,
    ...observer,
    workerFactory: () => worker,
    rpc() {
      throw new Error("Warnings must be handled at the host boundary");
    },
    diagnostic: (message: string) => diagnostics.push(message),
  };
  const host = new PluginHost(options);
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    for (let id = 1; id <= 33; id++) {
      worker.send({
        type: "rpc",
        id,
        operation: "diagnostics.warn",
        args: [`warning ${id} token=secret /private/file\nnext`],
      });
    }
    assertEquals(diagnostics.length, 33);
    assertEquals(
      diagnostics[0],
      "[builtin:example] warning 1 [redacted] [path] next",
    );
    assertEquals(host.diagnostics.length, 32);
    assertEquals(host.diagnostics[0], "warning 2 [redacted] [path] next");
    assertEquals(
      host.diagnostics.at(-1),
      "warning 33 [redacted] [path] next",
    );
    assert(!diagnostics.some((message) => /secret|private/.test(message)));
  } finally {
    await host.close();
  }
});

test("heartbeat and callback silence revoke authority, restart with backoff, fence generations and reconcile", async () => {
  const state = await tempDir("plugin-lifecycle-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const clock = new Clock(),
    workers: FakeWorker[] = [],
    observer = statusObserver();
  const authorities: PluginAuthority[] = [];
  const rpcCalls: string[] = [];
  const catalog = new PluginCatalog(state, builtins);
  const host = new PluginHost({
    catalog,
    clock,
    ...observer,
    workerFactory() {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    reconcile(authority) {
      authorities.push(authority);
    },
    rpc(_method, _args, authority) {
      rpcCalls.push(`${authority.source}:${authority.pluginId}`);
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    await Promise.resolve();
    workers[0].send({
      type: "rpc",
      id: 1,
      operation: "sessionData.get",
      args: ["s"],
      pluginId: "spoof",
      source: "user",
      generation: "spoof",
    });
    await Promise.resolve();
    assertEquals(rpcCalls, ["builtin:example"]);
    workers[0].pong = false;
    clock.advance(30_000);
    clock.advance(10_000);
    assertEquals(host.statuses()[0].status, "degraded");
    assert(!authorities[0].current());
    assert(authorities[0].signal.aborted);
    assert(workers[0].terminated);
    assertEquals(host.statuses()[0].retryAt, 45_000);
    clock.advance(5000);
    await observer.next("ready");
    await Promise.resolve();
    assertEquals(workers.length, 2);
    assertEquals(authorities.length, 2);
    workers[0].send({
      type: "rpc",
      id: 2,
      operation: "sessionData.get",
      args: ["stale"],
    });
    assertEquals(rpcCalls.length, 1);
    workers[1].complete = false;
    const callback = host.dispatch(
      "builtin",
      "example",
      "session.settled",
      {},
      "s",
    );
    const rejection = assertRejects(() => callback, Error, "retired");
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(10_000);
    await rejection;
    assertEquals(host.statuses()[0].retryAt, 65_000);
    clock.advance(10_000);
    await observer.next("ready");
    assertEquals(workers.length, 3);
    // Transport failures are recoverable too.
    workers[2].onmessageerror?.(new MessageEvent("messageerror"));
    assertEquals(host.statuses()[0].retryAt, 85_000);
  } finally {
    await host.close();
  }
  assertEquals(clock.timers.size, 0);
  assert(workers.every((worker) => worker.terminated));
});

for (const peerWaits of [false, true]) {
  test(`callback A times out independently of session B's ${peerWaits ? "host RPC wait" : "completed hooks"}`, async () => {
    const state = await tempDir("plugin-independent-deadlines-");
    const builtins = join(state, "builtins");
    await writePlugin(builtins);
    const catalog = new PluginCatalog(state, builtins);
    const clock = new Clock(),
      worker = new FakeWorker(),
      observer = statusObserver();
    const gate = Promise.withResolvers<void>();
    const host = new PluginHost({
      catalog,
      clock,
      ...observer,
      workerFactory: () => worker,
      rpc: () => gate.promise,
    });
    try {
      await host.start((await catalog.discover())[0]);
      await observer.next("ready");
      worker.complete = false;
      const a = host.dispatch("builtin", "example", "session.settled", {}, "A");
      const rejectedA = assertRejects(() => a, Error, "retired");
      await Promise.resolve();
      await Promise.resolve();
      worker.complete = true;
      await host.dispatch("builtin", "example", "session.settled", {}, "B");
      clock.advance(5000);
      worker.complete = !peerWaits;
      const b = host.dispatch("builtin", "example", "session.settled", {}, "B");
      const joinedB = peerWaits ? assertRejects(() => b, Error, "retired") : b;
      await Promise.resolve();
      await Promise.resolve();
      if (peerWaits) {
        const event = worker.messages.findLast((message) =>
          message.type === "event"
        )!;
        worker.send({
          type: "rpc",
          id: 100,
          callbackID: event.id,
          operation: "sessionData.get",
          args: ["B"],
        });
      } else await joinedB;
      clock.advance(5000);
      await rejectedA;
      await joinedB;
      assertEquals(host.statuses()[0].status, "degraded");
      assert(worker.terminated);
    } finally {
      gate.resolve();
      await host.close();
    }
    assertEquals(clock.timers.size, 0);
  });
}

test("a callback resumes only its remaining silence budget after its own host RPC", async () => {
  const state = await tempDir("plugin-remaining-deadline-");
  const builtins = join(state, "builtins");
  await writePlugin(builtins);
  const catalog = new PluginCatalog(state, builtins);
  const clock = new Clock(),
    worker = new FakeWorker(),
    observer = statusObserver();
  const gate = Promise.withResolvers<void>();
  const host = new PluginHost({
    catalog,
    clock,
    ...observer,
    workerFactory: () => worker,
    rpc: () => gate.promise,
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    worker.complete = false;
    const event = host.dispatch(
      "builtin",
      "example",
      "session.settled",
      {},
      "s",
    );
    const rejected = assertRejects(() => event, Error, "retired");
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(4000);
    const message = worker.messages.findLast((message) =>
      message.type === "event"
    )!;
    worker.send({
      type: "rpc",
      id: 100,
      callbackID: message.id,
      operation: "sessionData.get",
      args: ["s"],
    });
    clock.advance(20_000);
    assertEquals(host.statuses()[0].status, "ready");
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(5999);
    assertEquals(host.statuses()[0].status, "ready");
    clock.advance(1);
    await rejected;
    assert(worker.terminated);
  } finally {
    gate.resolve();
    await host.close();
  }
  assertEquals(clock.timers.size, 0);
});

test("callback deadline excludes host RPC wait and close immediately revokes then joins host work", async () => {
  const state = await tempDir("plugin-rpc-wait-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const clock = new Clock(),
    worker = new FakeWorker(),
    observer = statusObserver();
  worker.complete = false;
  let release!: () => void, authority!: PluginAuthority;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const catalog = new PluginCatalog(state, builtins);
  const host = new PluginHost({
    catalog,
    clock,
    ...observer,
    workerFactory: () => worker,
    rpc(_method, _args, current) {
      authority = current;
      return waiting;
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    const event = host.dispatch(
      "builtin",
      "example",
      "session.settled",
      {},
      "s",
    );
    const rejected = assertRejects(() => event, Error, "retired");
    await Promise.resolve();
    await Promise.resolve();
    worker.send({
      type: "rpc",
      id: 5,
      callbackID: worker.messages.findLast((message) =>
        message.type === "event"
      )!.id,
      operation: "sessionData.get",
      args: ["s"],
    });
    clock.advance(20_000);
    assertEquals(host.statuses()[0].status, "ready");
    assert(authority.current());
    const closing = host.close();
    assert(!authority.current());
    assert(authority.signal.aborted);
    assertEquals(host.close(), closing);
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await Promise.resolve();
    assertEquals(closed, false);
    release();
    await closing;
    assertEquals(closed, true);
    await rejected;
    assert(worker.terminated);
    assertEquals(
      worker.messages.filter((message) => message.type === "reply").length,
      0,
    );
  } finally {
    release();
    await host.close();
  }
  assertEquals(clock.timers.size, 0);
});

test("approved user Workers activate alongside embedded plugins without runtime gating", async () => {
  const state = await tempDir("plugin-approved-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const directory = await writePlugin(join(state, "plugins"), "user-example");
  const { digest } = await approveUserPlugin(directory, state);
  const catalog = new PluginCatalog(state, builtins),
    workers: FakeWorker[] = [];
  const host = new PluginHost({
    catalog,
    rpc() {},
    workerFactory() {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  try {
    const entries = await catalog.discover((source) =>
      source === "user" ? { enabled: true, approvedDigest: digest } : undefined
    );
    assertEquals((await catalog.prepare(entries[1])).source, "user");
    await host.start(entries[1]);
    assertEquals(host.statuses()[0].status, "ready");
    assertEquals(workers.length, 1);
    await host.start(entries[0]);
    assertEquals(workers.length, 2);
    await host.stop("user", "user-example");
    await host.start(entries[1]);
    assertEquals(workers.length, 3);
    await assertRejects(() => host.start(entries[1]), Error, "already started");
  } finally {
    await host.close();
  }
});

test("crash handler prevents default, healthy uptime resets backoff, and teardown bounds a silent disposer", async () => {
  const state = await tempDir("plugin-healthy-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const catalog = new PluginCatalog(state, builtins), clock = new Clock();
  const workers: FakeWorker[] = [], observer = statusObserver();
  const host = new PluginHost({
    catalog,
    clock,
    ...observer,
    rpc() {},
    workerFactory() {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  try {
    await host.start((await catalog.discover())[0]);
    await observer.next("ready");
    const crash = new ErrorEvent("error", {
      cancelable: true,
      message: "private token=secret",
    });
    workers[0].onerror?.call(workers[0] as unknown as Worker, crash);
    assert(crash.defaultPrevented);
    assertEquals(host.statuses()[0].lastError, "Plugin Worker crashed");
    clock.advance(5000);
    await observer.next("ready");
    clock.advance(30_000);
    await Promise.resolve();
    clock.advance(30_000);
    await Promise.resolve();
    workers[1].onerror?.call(
      workers[1] as unknown as Worker,
      new ErrorEvent("error"),
    );
    assertEquals(host.statuses()[0].retryAt, 70_000);
    clock.advance(5000);
    await observer.next("ready");
    workers[2].deactivate = false;
    const closing = host.close();
    clock.advance(2000);
    await closing;
    assert(workers[2].terminated);
  } finally {
    await host.close();
  }
  assertEquals(clock.timers.size, 0);
});
