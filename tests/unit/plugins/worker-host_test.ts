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
  isImportReadDenial,
  validateRpc,
  validateSessionValue,
  validWorkerMessage,
  workerPermissions,
} from "../../../core/plugins/rpc.ts";
import {
  sandboxNotice,
  sandboxProbe,
} from "../../../core/plugins/sandbox-probe.ts";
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

Deno.test("import read denial recognizes only permission errors for the exact outside path", () => {
  const outside = "/state/plugin-probe/outside/secret.mjs";
  assert(isImportReadDenial(new Deno.errors.PermissionDenied("read"), outside));
  assert(isImportReadDenial(new Deno.errors.NotCapable("read"), outside));
  assert(isImportReadDenial(
    new TypeError(
      `Requires read access to "${outside}", run again with the --allow-read flag`,
    ),
    outside,
  ));
  for (
    const error of [
      new Deno.errors.NotFound("Module not found"),
      new SyntaxError("Broken fixture"),
      new TypeError(`Module not found "${outside}"`),
      new TypeError(`Requires read access to "${outside}"`),
      new TypeError(
        `Requires read access to "/different/path", run again with --allow-read`,
      ),
      new TypeError(`Unrelated failure "${outside}" --allow-read`),
      null,
    ]
  ) assert(!isImportReadDenial(error, outside));
});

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
    const probe = await sandboxProbe(state);
    assertEquals(probe, { allowed: true, positive: true, denied: true });
    assertEquals(
      await Array.fromAsync(Deno.readDir(join(state, "plugin-probe"))),
      [],
    );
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

test("user Worker fails closed on inconclusive probe without affecting embedded plugins", async () => {
  const state = await tempDir("plugin-probe-denied-"),
    builtins = join(state, "builtins");
  await writePlugin(builtins);
  const directory = await writePlugin(join(state, "plugins"), "user-example");
  const { digest } = await approveUserPlugin(directory, state);
  const catalog = new PluginCatalog(state, builtins),
    workers: FakeWorker[] = [];
  let probes = 0;
  const host = new PluginHost({
    catalog,
    rpc() {},
    probe() {
      probes++;
      return Promise.resolve({
        allowed: false,
        positive: false,
        denied: false,
      });
    },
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
    assertEquals(host.statuses()[0].status, "failed");
    assertEquals(workers.length, 0);
    await host.start(entries[0]);
    assertEquals(workers.length, 1);
    assertEquals(probes, 1);
    await host.stop("user", "user-example");
    await host.start(entries[1]);
    assertEquals(probes, 1);
    await assertRejects(() => host.start(entries[1]), Error, "already started");
  } finally {
    await host.close();
  }
});

test("probe filesystem setup failure returns an explicit refusal", async () => {
  const state = await tempDir("plugin-probe-setup-");
  const file = join(state, "not-a-directory");
  await Deno.writeTextFile(file, "fixture");
  assertEquals(await sandboxProbe(file), {
    allowed: false,
    positive: false,
    denied: false,
    reason: sandboxNotice,
  });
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
