// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import type { Harness } from "@otk/harness";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
} from "@otk/store";
import {
  TargetError,
  type TargetExecEvent,
  type TargetProvider,
  type TargetPullEvent,
  type TargetSnapshot,
} from "@otk/target-contract";
import { installTargets } from "@otk/targets";
import { RpcRegistry } from "../../../core/mod.ts";
import { TargetsFeature } from "../../../core/features/targets.ts";
import {
  type ActiveTargetJob,
  answerTargetBrokerRequest,
  constantTimeEqual,
  createBoundedByteStream,
  mapBoundedConcurrency,
  ndjsonStream,
  sanitizeStatusDetail,
  sanitizeStreamEvent,
  TargetBroker,
  type TargetBrokerCaller,
  TargetStatusCache,
  TargetStatusProbeTracker,
  verifyBrokerAuthorization,
} from "../../../core/features/target-broker.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

interface FakeState {
  running: boolean;
  snapshots: TargetSnapshot[];
  syncedBytes: number;
  syncedSubdir?: string;
  execAborted: boolean;
  execCalls: number;
  snapshotCreateCalls: number;
  corruptPull: boolean;
  files: Record<string, Uint8Array>;
  failStatusWithRaw?: string;
  failStatusWithTyped?: TargetError;
  blockOperation?: "start" | "stop" | "sync" | "pull" | "snapshot";
  blockedAborted: boolean;
  onBlockedStart?: () => void;
}

function defaultFakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    running: true,
    snapshots: [],
    syncedBytes: 0,
    execAborted: false,
    execCalls: 0,
    snapshotCreateCalls: 0,
    corruptPull: false,
    files: {},
    blockedAborted: false,
    ...overrides,
  };
}

function waitForAbort(
  signal: AbortSignal | undefined,
  state: FakeState,
): Promise<void> {
  state.onBlockedStart?.();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      state.blockedAborted = true;
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal?.aborted) {
      finish();
      return;
    }
    signal?.addEventListener("abort", finish, { once: true });
    // Safety fallback if test forgot to abort (never reached in passing tests).
    const t = setTimeout(() => resolve(), 5000);
    signal?.addEventListener("abort", () => clearTimeout(t), { once: true });
  });
}

function createFakeProvider(state: FakeState): TargetProvider {
  return {
    kind: "fake-vm",
    descriptor: {
      kind: "fake-vm",
      label: "Fake VM",
      modes: ["static"],
      fields: [
        {
          key: "workspace",
          title: "Workspace",
          type: "string",
          required: true,
        },
      ],
      supportedCapabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    },
    validateConfig(config) {
      return Promise.resolve({ ...config });
    },
    publicConfig(config) {
      return config.workspace !== undefined
        ? { workspace: config.workspace }
        : {};
    },
    workspaceOf(config) {
      return String(config.workspace ?? "/home/tester/work");
    },
    status(target) {
      if (state.failStatusWithTyped) {
        return Promise.reject(state.failStatusWithTyped);
      }
      if (state.failStatusWithRaw) {
        return Promise.reject(new Error(state.failStatusWithRaw));
      }
      return Promise.resolve({
        id: target.id,
        state: state.running ? "running" : "stopped",
        workspace: String(target.config.workspace ?? "/home/tester/work"),
        address: "192.168.122.99",
      });
    },
    async start(_target, signal) {
      if (state.blockOperation === "start") {
        await waitForAbort(signal, state);
      }
      state.running = true;
    },
    async stop(_target, signal) {
      if (state.blockOperation === "stop") {
        await waitForAbort(signal, state);
      }
      state.running = false;
    },
    async *exec(_target, input): AsyncIterable<TargetExecEvent> {
      state.execCalls++;
      const enc = new TextEncoder();
      if (input.argv[0] === "raw-error-event") {
        yield {
          t: "error",
          message:
            "SSH transport failed (exit 255): ssh -i /home/user/.ssh/id_ed25519 root@192.168.122.99",
        };
        return;
      }
      if (input.argv[0] === "typed-error-event") {
        yield {
          t: "error",
          code: "guest_busy",
          message: "Guest is busy",
        };
        return;
      }
      if (input.argv[0] === "wait") {
        yield { t: "stdout", d: encodeBase64(enc.encode("started\n")) };
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            state.execAborted = true;
            resolve();
            return;
          }
          input.signal?.addEventListener("abort", () => {
            state.execAborted = true;
            resolve();
          }, { once: true });
        });
        yield { t: "exit", code: 143, signal: "SIGTERM" };
        return;
      }
      if (input.argv[0] === "fail") {
        yield { t: "stderr", d: encodeBase64(enc.encode("boom\n")) };
        yield { t: "exit", code: 42 };
        return;
      }
      const line = `cwd=${input.cwd ?? ""} env=${input.env?.FOO ?? ""} argv=${
        input.argv.join(" ")
      }\n`;
      yield { t: "stdout", d: encodeBase64(enc.encode(line)) };
      yield { t: "stderr", d: encodeBase64(enc.encode("diag\n")) };
      yield { t: "exit", code: 0 };
    },
    async sync(target, input) {
      if (state.blockOperation === "sync") {
        await input.stream.cancel().catch(() => {});
        await waitForAbort(input.signal, state);
      }
      let total = 0;
      const reader = input.stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      state.syncedBytes = total;
      state.syncedSubdir = input.subdir;
      const base = String(target.config.workspace ?? "/home/tester/work");
      return {
        bytes: total,
        destination: input.subdir ? `${base}/${input.subdir}` : base,
      };
    },
    async *pull(_target, input): AsyncIterable<TargetPullEvent> {
      if (state.blockOperation === "pull") {
        yield { t: "data", d: encodeBase64(new Uint8Array([1, 2])) };
        await waitForAbort(input.signal, state);
        return;
      }
      const data = state.files[input.path];
      if (!data) {
        yield {
          t: "error",
          code: "not_found",
          message: `File not found: ${input.path}`,
        };
        return;
      }
      const half = Math.floor(data.byteLength / 2);
      yield { t: "data", d: encodeBase64(data.slice(0, half)) };
      yield { t: "data", d: encodeBase64(data.slice(half)) };
      const sha256 = state.corruptPull
        ? "0".repeat(64)
        : createHash("sha256").update(data).digest("hex");
      yield { t: "end", sha256, size: data.byteLength };
    },
    snapshots: {
      async list(_target, signal) {
        if (state.blockOperation === "snapshot") {
          await waitForAbort(signal, state);
        }
        return [...state.snapshots];
      },
      create(_target, name) {
        state.snapshotCreateCalls++;
        const snap = { name, state: "running" };
        state.snapshots.push(snap);
        return Promise.resolve(snap);
      },
      revert(_target, name) {
        if (!state.snapshots.some((s) => s.name === name)) {
          return Promise.reject(
            new TargetError("not_found", `Missing snapshot: ${name}`, {
              status: 404,
            }),
          );
        }
        return Promise.resolve();
      },
      delete(_target, name) {
        state.snapshots = state.snapshots.filter((s) => s.name !== name);
        return Promise.resolve();
      },
    },
  };
}

async function runCliWithEnv(
  cliPath: string,
  env: Record<string, string>,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("/usr/bin/python3", {
    args: [cliPath, ...args],
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      ...env,
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function unixHttpRequest(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const conn = await Deno.connect({ transport: "unix", path: socketPath });
  try {
    const headerLines = [
      `${method} ${path} HTTP/1.1`,
      "Host: localhost",
      "Connection: close",
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      "",
      "",
    ].join("\r\n");
    await conn.write(new TextEncoder().encode(headerLines));
    const chunks: Uint8Array[] = [];
    const buf = new Uint8Array(4096);
    while (true) {
      const n = await conn.read(buf);
      if (n === null) break;
      chunks.push(buf.slice(0, n));
    }
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    const text = new TextDecoder().decode(merged);
    const [head, ...rest] = text.split("\r\n\r\n");
    const statusLine = head.split("\r\n")[0] ?? "";
    const status = Number(statusLine.split(" ")[1] ?? "0");
    return { status, body: rest.join("\r\n\r\n") };
  } finally {
    try {
      conn.close();
    } catch {
      // Already closed.
    }
  }
}

test("broker helper units: constantTimeEqual, verifyBrokerAuthorization, mapBoundedConcurrency, createBoundedByteStream, TargetStatusCache, sanitizeStreamEvent", async () => {
  assert(constantTimeEqual("abc123", "abc123"));
  assert(!constantTimeEqual("abc123", "abc124"));
  assert(!constantTimeEqual("abc123", "abc12"));

  // Missing Authorization allowed (v1 compat); wrong/malformed rejected; valid accepted.
  assert(verifyBrokerAuthorization(null, "secret-token"));
  assert(verifyBrokerAuthorization("Bearer secret-token", "secret-token"));
  assert(!verifyBrokerAuthorization("Bearer wrong-token", "secret-token"));
  assert(!verifyBrokerAuthorization("Bearer ", "secret-token"));
  assert(!verifyBrokerAuthorization("Basic dXNlcjpwYXNz", "secret-token"));
  assert(!verifyBrokerAuthorization("Bearer anything", undefined));

  // mapBoundedConcurrency enforces concurrency cap and preserves order.
  let inFlight = 0;
  let peak = 0;
  const mapped = await mapBoundedConcurrency(
    [1, 2, 3, 4, 5, 6],
    2,
    async (item) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return item * 10;
    },
  );
  assertEquals(mapped, [10, 20, 30, 40, 50, 60]);
  assert(peak <= 2);

  // createBoundedByteStream fails with 413 TargetError when exceeding maxBytes.
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.enqueue(new Uint8Array(10));
      controller.close();
    },
  });
  const bounded = createBoundedByteStream(source, 15);
  const reader = bounded.getReader();
  const first = await reader.read();
  assertEquals(first.value?.byteLength, 10);
  await assertRejects(
    () => reader.read(),
    TargetError,
    "Sync payload exceeds limit of 15 bytes",
  );

  // TargetStatusCache honors TTL, revision changes, and explicit deletes.
  const cache = new TargetStatusCache(1000);
  cache.set("vm-1", 1, "running", 100);
  assertEquals(cache.get("vm-1", 1, 500), "running");
  assertEquals(cache.get("vm-1", 2, 500), undefined);
  cache.set("vm-1", 2, "stopped", 500);
  assertEquals(cache.get("vm-1", 2, 1600), undefined);
  cache.set("vm-1", 2, "running", 2000);
  cache.delete("vm-1");
  assertEquals(cache.get("vm-1", 2, 2001), undefined);

  // sanitizeStreamEvent redacts raw error strings and preserves typed safe errors.
  const logged: string[] = [];
  const redacted = sanitizeStreamEvent(
    { t: "error", message: "virsh -c qemu+ssh://192.168.122.1/system fail" },
    "exec:vm-1",
    (ctx, err) => logged.push(`${ctx}:${String(err)}`),
  );
  assertEquals(redacted, {
    t: "error",
    code: "target_error",
    message: "Target operation failed",
  });
  assertEquals(logged.length, 1);
  assert(logged[0].includes("192.168.122.1"));

  const typedEv = sanitizeStreamEvent(
    { t: "error", code: "not_found", message: "File not found" },
    "pull:vm-1",
    () => {},
  );
  assertEquals(typedEv, {
    t: "error",
    code: "not_found",
    message: "File not found",
  });

  // sanitizeStatusDetail redacts raw detail, logs host-side, and returns safe public text.
  const detailLogs: string[] = [];
  assertEquals(
    sanitizeStatusDetail(
      "error",
      "virsh -c qemu:///system failed on /run/libvirt-sock",
      "status-detail:vm-1",
      (ctx, err) => detailLogs.push(`${ctx}:${String(err)}`),
    ),
    "Target reported an error",
  );
  assertEquals(detailLogs.length, 1);
  assert(detailLogs[0].includes("qemu:///system"));
  assertEquals(
    sanitizeStatusDetail("unknown", "raw host err", "ctx", () => {}),
    "Target status is unavailable",
  );
  assertEquals(
    sanitizeStatusDetail("running", "raw debug path", "ctx", () => {}),
    undefined,
  );
  assertEquals(
    sanitizeStatusDetail("error", "   ", "ctx", () => {}),
    undefined,
  );

  // TargetStatusProbeTracker ignores late settlement on cached unknown and clears once settled.
  const tracker = new TargetStatusProbeTracker();
  const probeCache = new TargetStatusCache(5_000);
  let resolveLate!: (
    v: { id: string; state: "running"; workspace: string },
  ) => void;
  let probeCalls = 0;
  const lateProvider: TargetProvider = {
    kind: "late-vm",
    validateConfig: (c) => Promise.resolve({ ...c }),
    workspaceOf: () => "/work",
    status() {
      probeCalls++;
      return new Promise((r) => {
        resolveLate = r;
      });
    },
    async *exec() {
      yield { t: "exit", code: 0 };
    },
    sync: () => Promise.resolve({ bytes: 0, destination: "/work" }),
    async *pull() {},
  };
  const fakeRecord = {
    id: "vm-late",
    label: "Late VM",
    provider: "late-vm",
    config: { workspace: "/work" },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const timedOutState = await tracker.probe(fakeRecord, lateProvider, {
    signal: new AbortController().signal,
    timeoutMs: 25,
    cache: probeCache,
    onError: () => {},
  });
  assertEquals(timedOutState, "unknown");
  assertEquals(tracker.has("vm-late"), true);
  assertEquals(tracker.size, 1);
  assertEquals(probeCache.get("vm-late", 1), "unknown");
  // Late settlement must NOT overwrite cached unknown and must release the in-flight slot.
  resolveLate({ id: "vm-late", state: "running", workspace: "/work" });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(tracker.has("vm-late"), false);
  assertEquals(tracker.size, 0);
  assertEquals(probeCache.get("vm-late", 1), "unknown");
  assertEquals(probeCalls, 1);
});

test("TargetBroker returns uniform 404 for missing/ungranted targets, redacts raw host errors, and hides provider kinds", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const state = defaultFakeState();
  const logged: Array<{ context: string; error: unknown }> = [];
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const broker = new TargetBroker(feature, {
    onError: (context, error) => logged.push({ context, error }),
  });
  const scope = { kind: "program", id: "prog-1" } as const;
  const caller: TargetBrokerCaller = {
    leaseID: "lease-1",
    scope,
    token: "tok-1",
  };
  const activeJobs = new Map<string, ActiveTargetJob>();
  const reqOpts = {
    onError: (context: string, error: unknown) =>
      logged.push({ context, error }),
  };

  try {
    store.upsert({
      id: "vm-1",
      label: "Build VM",
      provider: "fake-vm",
      config: {
        workspace: "/home/tester/work",
        sshKeyPath: "/home/user/.ssh/secret_key",
      },
      capabilities: { lifecycle: { start: false, stop: false } },
    });
    store.upsert({
      id: "vm-missing-prov",
      label: "Orphan Provider",
      provider: "secret-provider-kind",
      config: { workspace: "/work" },
      capabilities: {},
    });

    // Wrong Bearer token -> 401.
    const badAuth = await answerTargetBrokerRequest(
      new Request("http://localhost/targets", {
        headers: { authorization: "Bearer wrong" },
      }),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(badAuth.status, 401);

    // Ungranted target and nonexistent target BOTH return uniform 404 "Target not found".
    const ungranted = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/status"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    const missing = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/nope/status"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(ungranted.status, 404);
    assertEquals(missing.status, 404);
    assertEquals(await ungranted.json(), await missing.json());

    // Unavailable provider returns 503 without leaking provider kind; raw kind logged host-side.
    store.grant(scope, "vm-missing-prov");
    const unavailable = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-missing-prov/status"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(unavailable.status, 503);
    const unavailBody = JSON.stringify(await unavailable.json());
    assert(!unavailBody.includes("secret-provider-kind"));
    assert(
      logged.some((entry) =>
        String(entry.error).includes("secret-provider-kind")
      ),
    );

    // Grant vm-1 -> visible, host config hidden, disabled start still 403.
    store.grant(scope, "vm-1");
    const listAfter = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    const listed = await listAfter.json();
    assert(!JSON.stringify(listed).includes("secret_key"));

    const startDenied = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/start", { method: "POST" }),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(startDenied.status, 403);

    // Raw host error from provider is logged host-side ONLY and never crosses the socket.
    state.failStatusWithRaw =
      "virsh -c qemu+ssh://root@192.168.122.1/system failed: /home/user/.ssh/id_ed25519";
    const rawFail = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/status"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(rawFail.status, 500);
    const rawBody = await rawFail.json();
    assertEquals(rawBody, {
      error: "Target operation failed",
      code: "internal",
    });
    assert(!JSON.stringify(rawBody).includes("192.168.122.1"));
    assert(logged.some((e) => String(e.error).includes("192.168.122.1")));
    state.failStatusWithRaw = undefined;

    // Typed TargetError preserves safeMessage and status.
    state.failStatusWithTyped = new TargetError(
      "guest_unreachable",
      "Target VM is unreachable",
      { status: 502 },
    );
    const typedFail = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/status"),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(typedFail.status, 502);
    assertEquals(await typedFail.json(), {
      error: "Target VM is unreachable",
      code: "guest_unreachable",
    });
    state.failStatusWithTyped = undefined;

    // Streamed raw error event in exec is redacted; typed error event passes safely.
    const rawExec = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["raw-error-event"] }),
      }),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    const rawExecText = await rawExec.text();
    assert(!rawExecText.includes("192.168.122.99"));
    assert(!rawExecText.includes("/home/user/.ssh"));
    assert(rawExecText.includes("Target operation failed"));

    const typedExec = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["typed-error-event"] }),
      }),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    const typedExecText = await typedExec.text();
    assert(typedExecText.includes('"code":"guest_busy"'));
    assert(typedExecText.includes("Guest is busy"));

    // Detached exec is rejected.
    const detached = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["echo", "hi"], detach: true }),
      }),
      caller,
      feature,
      activeJobs,
      reqOpts,
    );
    assertEquals(detached.status, 400);
  } finally {
    await broker.close();
    feature.close();
    db.close();
  }
});

test("ndjsonStream drives pull-based backpressure, emits job + ping heartbeats, and calls iterator.return() on cancel", async () => {
  let produced = 0;
  let cleanedUp = false;
  let finallyCalled = false;

  async function* slowProducer() {
    try {
      for (let i = 0; i < 50; i++) {
        produced++;
        yield { t: "stdout", n: i };
      }
    } finally {
      cleanedUp = true;
    }
  }

  const resp = ndjsonStream({
    iterable: slowProducer(),
    initialEvent: { t: "job", id: "job-test-1" },
    onFinally: () => {
      finallyCalled = true;
    },
  });

  // Before the consumer reads, nothing has been pulled from the async generator!
  await Promise.resolve();
  assertEquals(produced, 0);

  const reader = resp.body!.getReader();
  const dec = new TextDecoder();

  // First chunk is the initial { t: "job", id } event.
  const first = await reader.read();
  assertEquals(JSON.parse(dec.decode(first.value)), {
    t: "job",
    id: "job-test-1",
  });

  // Reading one producer event pulls at most 2 items (never draining all 50).
  const second = await reader.read();
  assertEquals(JSON.parse(dec.decode(second.value)), { t: "stdout", n: 0 });
  assert(produced <= 2, `expected pull backpressure (<=2), got ${produced}`);

  // Cancelling the stream invokes iterator.return() and onFinally().
  await reader.cancel();
  assertEquals(cleanedUp, true);
  assertEquals(finallyCalled, true);

  // Quiet exec stream emits periodic { t: "ping" } heartbeats without leaking timers.
  let releaseQuiet!: () => void;
  async function* quietProducer() {
    await new Promise<void>((r) => {
      releaseQuiet = r;
    });
    yield { t: "exit", code: 0 };
  }
  const pingResp = ndjsonStream({
    iterable: quietProducer(),
    initialEvent: { t: "job", id: "job-ping" },
    heartbeatMs: 25,
  });
  const pingReader = pingResp.body!.getReader();
  const jobChunk = await pingReader.read();
  assertEquals(JSON.parse(dec.decode(jobChunk.value)).t, "job");
  const pingChunk = await pingReader.read();
  assertEquals(JSON.parse(dec.decode(pingChunk.value)), { t: "ping" });
  releaseQuiet();
  const exitChunk = await pingReader.read();
  assertEquals(JSON.parse(dec.decode(exitChunk.value)), { t: "exit", code: 0 });
  assertEquals((await pingReader.read()).done, true);
});

test("TargetBroker tracks all operations as jobs, enforces per-lease cap, lease-scoped /jobs/:id/cancel, post-body grant recheck, and onEdit cancel", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const state = defaultFakeState();
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const scope = { kind: "program", id: "prog-jobs" } as const;
  const callerA: TargetBrokerCaller = { leaseID: "lease-A", scope };
  const callerB: TargetBrokerCaller = { leaseID: "lease-B", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();
  const broker = new TargetBroker(feature);
  // Mirror TargetBroker's onEdit / onRevoke hooks onto our unit-test activeJobs map too.
  const removeHook = feature.addHooks({
    onRevoke: (s, id) => {
      for (const j of activeJobs.values()) {
        if (
          j.targetID === id && j.scope.kind === s.kind && j.scope.id === s.id
        ) {
          j.abort.abort();
        }
      }
    },
    onEdit: (id, fields) => {
      if (fields.length > 0) {
        for (const j of activeJobs.values()) {
          if (j.targetID === id) j.abort.abort();
        }
      }
    },
  });

  try {
    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "VM 1",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work", host: "10.0.0.10" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    });
    await rpc.dispatch("targets.grant", { scope, targetID: "vm-1" });

    // 1. Start exec job on Lease A, verify first NDJSON event is { t: "job", id }.
    const execResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["wait"] }),
      }),
      callerA,
      feature,
      activeJobs,
      { maxJobsPerLease: 2 },
    );
    const dec = new TextDecoder();
    const reader = execResp.body!.getReader();
    const first = JSON.parse(dec.decode((await reader.read()).value));
    assertEquals(first.t, "job");
    assertMatch(first.id, /^[0-9a-f-]{36}$/);
    const jobID = first.id as string;

    // Read "started\n" so exec is actively waiting on signal.
    const startedEv = JSON.parse(dec.decode((await reader.read()).value));
    assertEquals(startedEv.t, "stdout");
    assertEquals(activeJobs.size, 1);

    // 2. Cross-lease cancel (Lease B, even same scope!) returns 404 and does NOT abort Lease A's job.
    const crossCancel = await answerTargetBrokerRequest(
      new Request(`http://localhost/jobs/${jobID}/cancel`, { method: "POST" }),
      callerB,
      feature,
      activeJobs,
    );
    assertEquals(crossCancel.status, 404);
    assertEquals(state.execAborted, false);
    assertEquals(activeJobs.has(jobID), true);

    // Unknown job ID also returns 404.
    const unknownCancel = await answerTargetBrokerRequest(
      new Request("http://localhost/jobs/does-not-exist/cancel", {
        method: "POST",
      }),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(unknownCancel.status, 404);

    // 3. Per-lease concurrent job cap (maxJobsPerLease: 2): second job succeeds, third gets 429.
    const execResp2 = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["wait"] }),
      }),
      callerA,
      feature,
      activeJobs,
      { maxJobsPerLease: 2 },
    );
    assertEquals(execResp2.status, 200);
    const reader2 = execResp2.body!.getReader();
    const job2 = JSON.parse(dec.decode((await reader2.read()).value)).id;

    const capped = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/start", { method: "POST" }),
      callerA,
      feature,
      activeJobs,
      { maxJobsPerLease: 2 },
    );
    assertEquals(capped.status, 429);

    // 4. Owning lease (Lease A) cancels jobID -> 200 { cancelled: true } and aborts job.
    const ownCancel = await answerTargetBrokerRequest(
      new Request(`http://localhost/jobs/${jobID}/cancel`, { method: "POST" }),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(ownCancel.status, 200);
    assertEquals(await ownCancel.json(), { cancelled: true });
    while (!(await reader.read()).done) {
      // drain
    }
    assertEquals(state.execAborted, true);
    assertEquals(activeJobs.has(jobID), false);

    // 5. Benign label edit does NOT cancel job2; security-field edit (host) DOES cancel job2!
    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "VM 1 Renamed",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work", host: "10.0.0.10" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    });
    assertEquals(activeJobs.get(job2)?.abort.signal.aborted, false);

    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "VM 1 Renamed",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work", host: "10.0.0.99" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    });
    assertEquals(activeJobs.get(job2)?.abort.signal.aborted, true);
    await reader2.cancel();
    assertEquals(activeJobs.size, 0);

    // 6. Verify non-exec operations (start, stop, sync, pull, snapshot) are tracked & cancellable via /jobs/:id/cancel.
    for (
      const op of ["start", "stop", "sync", "pull", "snapshot"] as const
    ) {
      state.blockOperation = op;
      state.blockedAborted = false;
      let startedResolve!: () => void;
      const startedPromise = new Promise<void>((r) => {
        startedResolve = r;
      });
      state.onBlockedStart = () => startedResolve();

      const req = op === "start"
        ? new Request("http://localhost/targets/vm-1/start", { method: "POST" })
        : op === "stop"
        ? new Request("http://localhost/targets/vm-1/stop", { method: "POST" })
        : op === "sync"
        ? new Request("http://localhost/targets/vm-1/sync", {
          method: "POST",
          body: new Uint8Array([1, 2, 3]),
        })
        : op === "pull"
        ? new Request("http://localhost/targets/vm-1/pull?path=/work/a")
        : new Request("http://localhost/targets/vm-1/snapshots");

      const respPromise = answerTargetBrokerRequest(
        req,
        callerA,
        feature,
        activeJobs,
        { onError: () => {} },
      );

      let pullReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      if (op === "pull") {
        const pullResp = await respPromise;
        pullReader = pullResp.body!.getReader();
        await pullReader.read(); // first data chunk
        // Kick next pull so waitForAbort runs.
        const secondPull = pullReader.read();
        await startedPromise;
        assertEquals(activeJobs.size, 1);
        const [activeID] = activeJobs.keys();
        const c = await answerTargetBrokerRequest(
          new Request(`http://localhost/jobs/${activeID}/cancel`, {
            method: "POST",
          }),
          callerA,
          feature,
          activeJobs,
        );
        assertEquals(c.status, 200);
        await secondPull;
        while (!(await pullReader.read()).done) {
          // drain
        }
      } else {
        await startedPromise;
        assertEquals(activeJobs.size, 1);
        const [activeID] = activeJobs.keys();
        const c = await answerTargetBrokerRequest(
          new Request(`http://localhost/jobs/${activeID}/cancel`, {
            method: "POST",
          }),
          callerA,
          feature,
          activeJobs,
        );
        assertEquals(c.status, 200);
        const resp = await respPromise;
        assertEquals(resp.status, 499);
      }
      assertEquals(state.blockedAborted, true);
      assertEquals(activeJobs.size, 0);
    }
    state.blockOperation = undefined;
    state.onBlockedStart = undefined;

    // 7. Post-body grant recheck on exec: grant revoked while JSON body is still streaming -> 404, provider.exec NOT called.
    const callsBefore = state.execCalls;
    let bodyCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const delayedExecReq = new Request("http://localhost/targets/vm-1/exec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          bodyCtrl = controller;
        },
      }),
    });
    const delayedExecPromise = answerTargetBrokerRequest(
      delayedExecReq,
      callerA,
      feature,
      activeJobs,
    );
    // Job is registered synchronously BEFORE body finishes!
    assertEquals(activeJobs.size, 1);
    store.revoke(scope, "vm-1");
    bodyCtrl.enqueue(
      new TextEncoder().encode(JSON.stringify({ argv: ["echo", "late"] })),
    );
    bodyCtrl.close();
    const delayedExecResp = await delayedExecPromise;
    assertEquals(delayedExecResp.status, 404);
    assertEquals(state.execCalls, callsBefore);
    assertEquals(activeJobs.size, 0);

    // 8. Post-body capability recheck on snapshot create: capability revoked mid-body -> 403, create NOT called.
    store.grant(scope, "vm-1");
    const snapCallsBefore = state.snapshotCreateCalls;
    let snapCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const delayedSnapReq = new Request(
      "http://localhost/targets/vm-1/snapshots",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            snapCtrl = controller;
          },
        }),
      },
    );
    const delayedSnapPromise = answerTargetBrokerRequest(
      delayedSnapReq,
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(activeJobs.size, 1);
    store.upsert({
      id: "vm-1",
      label: "VM 1 Renamed",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work", host: "10.0.0.99" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: false },
      },
    });
    snapCtrl.enqueue(
      new TextEncoder().encode(JSON.stringify({ name: "should-not-create" })),
    );
    snapCtrl.close();
    const delayedSnapResp = await delayedSnapPromise;
    assertEquals(delayedSnapResp.status, 403);
    assertEquals(state.snapshotCreateCalls, snapCallsBefore);
    assertEquals(activeJobs.size, 0);
  } finally {
    removeHook();
    await broker.close();
    feature.close();
    db.close();
  }
});

test("GET /targets uses bounded concurrency, per-probe timeout returning unknown, and short cache invalidated on stop/edit", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  let inFlight = 0;
  let peak = 0;
  let statusCalls = 0;
  let fastState: "running" | "stopped" = "running";
  const provider: TargetProvider = {
    kind: "probe-vm",
    descriptor: {
      kind: "probe-vm",
      label: "Probe VM",
      modes: ["static"],
      fields: [
        {
          key: "workspace",
          title: "Workspace",
          type: "string",
          required: true,
        },
      ],
      supportedCapabilities: {
        lifecycle: { stop: true },
      },
    },
    validateConfig: (c) => Promise.resolve({ ...c }),
    publicConfig: (
      c,
    ) => (c.workspace !== undefined ? { workspace: c.workspace } : {}),
    workspaceOf: (c) => String(c.workspace ?? "/work"),
    async status(target, signal) {
      statusCalls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (target.id === "vm-slow") {
          await new Promise<void>((_, reject) => {
            if (signal?.aborted) {
              reject(new DOMException("aborted", "AbortError"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          });
        }
        await new Promise((r) => setTimeout(r, 15));
        return {
          id: target.id,
          state: fastState,
          workspace: "/work",
        };
      } finally {
        inFlight--;
      }
    },
    stop() {
      fastState = "stopped";
      return Promise.resolve();
    },
    async *exec() {
      yield { t: "exit", code: 0 };
    },
    sync: () => Promise.resolve({ bytes: 0, destination: "/work" }),
    async *pull() {},
  };

  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [provider]);
  const scope = { kind: "program", id: "prog-list" } as const;
  const caller: TargetBrokerCaller = { leaseID: "lease-list", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();
  const statusCache = new TargetStatusCache(5_000);
  const opts = {
    statusCache,
    statusConcurrency: 2,
    statusProbeTimeoutMs: 60,
    onError: () => {},
  };

  try {
    for (const id of ["vm-1", "vm-2", "vm-3", "vm-4", "vm-slow", "vm-5"]) {
      store.upsert({
        id,
        label: id,
        provider: "probe-vm",
        config: { workspace: "/work" },
        capabilities: { lifecycle: { stop: true } },
      });
      store.grant(scope, id);
    }

    const firstResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      caller,
      feature,
      activeJobs,
      opts,
    );
    assertEquals(firstResp.status, 200);
    const firstList = (await firstResp.json()).targets as Array<{
      id: string;
      state: string;
    }>;
    assertEquals(firstList.length, 6);
    assert(peak <= 2, `expected bounded concurrency <=2, got ${peak}`);
    const byId = Object.fromEntries(firstList.map((t) => [t.id, t.state]));
    assertEquals(byId["vm-slow"], "unknown");
    assertEquals(byId["vm-1"], "running");
    assertEquals(byId["vm-5"], "running");
    const callsAfterFirst = statusCalls;
    assertEquals(callsAfterFirst, 6);

    // Second GET /targets within cache TTL hits cache (0 extra provider.status calls).
    const cachedResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      caller,
      feature,
      activeJobs,
      opts,
    );
    assertEquals(cachedResp.status, 200);
    assertEquals(statusCalls, callsAfterFirst);

    // Stopping vm-1 invalidates vm-1's cache entry and re-probes only vm-1.
    const stopResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/stop", { method: "POST" }),
      caller,
      feature,
      activeJobs,
      opts,
    );
    assertEquals(stopResp.status, 200);
    const afterStopResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      caller,
      feature,
      activeJobs,
      opts,
    );
    const afterStop = (await afterStopResp.json()).targets as Array<{
      id: string;
      state: string;
    }>;
    assertEquals(
      afterStop.find((t) => t.id === "vm-1")?.state,
      "stopped",
    );
    assertEquals(statusCalls, callsAfterFirst + 1);
  } finally {
    feature.close();
    db.close();
  }
});

test("real Python otk-target CLI round-trips via broker.json + Bearer auth, v1 compat, streaming chunked sync, SIGINT cancel, pull verify, and staged socket cleanup", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const root = await fixture();
  const home = join(root, "home");
  const control = join(root, "otk");
  await Deno.mkdir(home, { recursive: true });
  await Deno.mkdir(control, { mode: 0o700 });

  const payload = new TextEncoder().encode(
    "hello-target-artifact-0123456789\n",
  );
  const state = defaultFakeState({
    running: false,
    files: { "/home/tester/work/out.bin": payload },
  });
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const broker = new TargetBroker(feature, {
    defaultSyncMaxBytes: 2 * 1024 * 1024, // 2 MiB for streaming + 413 test
    onError: () => {},
  });
  const scope = { kind: "program", id: "prog-cli" } as const;
  const installed = await installTargets(home);
  const lease = await broker.open({
    scope,
    directory: installed,
    stagingDir: control,
  });

  try {
    // Verify hardened random socket + 0600 broker.json staged via host-private control dir.
    assertMatch(lease.socketPath, /\/b-[0-9a-f]{10}$/);
    const sockStat = await Deno.lstat(lease.socketPath);
    assert(sockStat.isSocket);
    assertEquals(sockStat.mode! & 0o777, 0o600);

    assert(lease.brokerPath !== undefined);
    const metaStat = await Deno.lstat(lease.brokerPath);
    assertEquals(metaStat.mode! & 0o777, 0o600);
    const meta = JSON.parse(await Deno.readTextFile(lease.brokerPath));
    assertEquals(meta.v, 1);
    assertEquals(meta.transport, "unix");
    assertMatch(meta.path, /^b-[0-9a-f]{10}$/);
    assert(!meta.path.includes(home)); // Never leaks host paths!
    assertEquals(meta.token, lease.token);
    assertMatch(meta.token, /^[0-9a-f]{64}$/);

    // Verify Bearer auth enforcement + v1 compat on the live Unix socket!
    const v1NoHeader = await unixHttpRequest(lease.socketPath, "GET", "/ready");
    assertEquals(v1NoHeader.status, 200);
    assertEquals(v1NoHeader.body.trim(), "otk-targets-v1");

    const validBearer = await unixHttpRequest(
      lease.socketPath,
      "GET",
      "/ready",
      { Authorization: `Bearer ${lease.token}` },
    );
    assertEquals(validBearer.status, 200);

    const wrongBearer = await unixHttpRequest(
      lease.socketPath,
      "GET",
      "/ready",
      { Authorization: "Bearer deadbeef" },
    );
    assertEquals(wrongBearer.status, 401);

    store.upsert({
      id: "iput-vm",
      label: "iput VM",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    });
    store.grant(scope, "iput-vm");

    // CLI discovers broker.json purely from HOME (no OTK_TARGET_SOCKET env var!).
    const homeEnv = { HOME: home };

    const listed = await runCliWithEnv(installed.cliPath, homeEnv, ["list"]);
    assertEquals(listed.code, 0, listed.stderr);
    assert(
      listed.stdout.includes("iput-vm\tiput VM\tstopped\t/home/tester/work"),
    );

    const started = await runCliWithEnv(installed.cliPath, homeEnv, [
      "start",
      "iput-vm",
    ]);
    assertEquals(started.code, 0, started.stderr);
    assertEquals(state.running, true);

    const status = await runCliWithEnv(installed.cliPath, homeEnv, [
      "status",
      "iput-vm",
    ]);
    assertEquals(status.code, 0, status.stderr);
    assert(status.stdout.includes("iput-vm: running"));

    const execOk = await runCliWithEnv(installed.cliPath, homeEnv, [
      "exec",
      "iput-vm",
      "--cwd",
      "/home/tester/work",
      "--env",
      "FOO=bar",
      "--",
      "echo",
      "hi",
    ]);
    assertEquals(execOk.code, 0, execOk.stderr);
    assertEquals(execOk.stdout, "cwd=/home/tester/work env=bar argv=echo hi\n");
    assertEquals(execOk.stderr, "diag\n");

    const execFail = await runCliWithEnv(installed.cliPath, homeEnv, [
      "exec",
      "iput-vm",
      "--",
      "fail",
    ]);
    assertEquals(execFail.code, 42);
    assertEquals(execFail.stderr, "boom\n");

    // --detach is rejected by CLI.
    const detachFail = await runCliWithEnv(installed.cliPath, homeEnv, [
      "exec",
      "iput-vm",
      "--detach",
      "--",
      "echo",
      "no",
    ]);
    assert(detachFail.code !== 0);
    assert(detachFail.stderr.includes("not supported"));

    // SIGINT during exec sends POST /jobs/<id>/cancel and aborts server-side exec cleanly.
    const child = new Deno.Command("/usr/bin/python3", {
      args: [installed.cliPath, "exec", "iput-vm", "--", "wait"],
      env: {
        HOME: home,
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      },
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const outReader = child.stdout.getReader();
    const first = await outReader.read();
    assertEquals(new TextDecoder().decode(first.value), "started\n");
    outReader.releaseLock();
    child.kill("SIGINT");
    const killedStatus = await child.status;
    assert(killedStatus.code !== 0);
    await child.stdout.cancel().catch(() => {});
    await child.stderr.cancel().catch(() => {});
    for (let i = 0; i < 40 && !state.execAborted; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assertEquals(state.execAborted, true);

    // Streaming chunked sync of a multi-hundred-KB directory (under 2 MiB limit).
    const srcDir = join(home, "sync-src");
    await Deno.mkdir(srcDir, { recursive: true });
    await Deno.writeFile(
      join(srcDir, "chunked.bin"),
      new Uint8Array(512 * 1024).fill(0x41),
    );
    const synced = await runCliWithEnv(installed.cliPath, homeEnv, [
      "sync",
      "iput-vm",
      srcDir,
      "repo",
    ]);
    assertEquals(synced.code, 0, synced.stderr);
    assert(state.syncedBytes >= 512 * 1024);
    assertEquals(state.syncedSubdir, "repo");
    assert(synced.stdout.includes("/home/tester/work/repo"));

    // Streaming chunked sync exceeding broker maxBytes (2 MiB) fails with HTTP 413.
    const bigDir = join(home, "sync-big");
    await Deno.mkdir(bigDir, { recursive: true });
    await Deno.writeFile(
      join(bigDir, "huge.bin"),
      new Uint8Array(2_500_000).fill(0x42),
    );
    const tooBig = await runCliWithEnv(installed.cliPath, homeEnv, [
      "sync",
      "iput-vm",
      bigDir,
    ]);
    assert(tooBig.code !== 0);
    assert(
      tooBig.stderr.includes("413") || tooBig.stderr.includes("limit") ||
        tooBig.stderr.includes("Broken pipe") ||
        tooBig.stderr.includes("Connection reset"),
      `unexpected error for oversized sync: ${tooBig.stderr}`,
    );

    // Pull with valid SHA-256 succeeds and writes exact bytes.
    const pulledFile = join(home, "pulled.bin");
    const pulled = await runCliWithEnv(installed.cliPath, homeEnv, [
      "pull",
      "iput-vm",
      "/home/tester/work/out.bin",
      pulledFile,
    ]);
    assertEquals(pulled.code, 0, pulled.stderr);
    assertEquals(await Deno.readFile(pulledFile), payload);

    // Pull with mismatched SHA-256 fails and deletes partial file.
    state.corruptPull = true;
    const badFile = join(home, "bad.bin");
    const badPull = await runCliWithEnv(installed.cliPath, homeEnv, [
      "pull",
      "iput-vm",
      "/home/tester/work/out.bin",
      badFile,
    ]);
    assert(badPull.code !== 0);
    assert(badPull.stderr.includes("mismatch"));
    let badExists = true;
    try {
      await Deno.stat(badFile);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) badExists = false;
      else throw error;
    }
    assertEquals(badExists, false);

    // Snapshots round-trip.
    const snapCreate = await runCliWithEnv(installed.cliPath, homeEnv, [
      "snapshot",
      "iput-vm",
      "create",
      "before-flash",
    ]);
    assertEquals(snapCreate.code, 0, snapCreate.stderr);
    const snapList = await runCliWithEnv(installed.cliPath, homeEnv, [
      "snapshot",
      "iput-vm",
      "list",
    ]);
    assertEquals(snapList.code, 0, snapList.stderr);
    assert(snapList.stdout.includes("before-flash"));
    const snapRevert = await runCliWithEnv(installed.cliPath, homeEnv, [
      "snapshot",
      "iput-vm",
      "revert",
      "before-flash",
    ]);
    assertEquals(snapRevert.code, 0, snapRevert.stderr);
    const snapDelete = await runCliWithEnv(installed.cliPath, homeEnv, [
      "snapshot",
      "iput-vm",
      "delete",
      "before-flash",
    ]);
    assertEquals(snapDelete.code, 0, snapDelete.stderr);

    const stopped = await runCliWithEnv(installed.cliPath, homeEnv, [
      "stop",
      "iput-vm",
    ]);
    assertEquals(stopped.code, 0, stopped.stderr);
    assertEquals(state.running, false);

    // OTK_TARGETS_SOCKET fallback works seamlessly (v1 compat without broker.json).
    const viaEnv = await runCliWithEnv(
      installed.cliPath,
      { OTK_TARGETS_SOCKET: lease.socketPath },
      ["status", "iput-vm"],
    );
    assertEquals(viaEnv.code, 0, viaEnv.stderr);
    assert(viaEnv.stdout.includes("iput-vm: stopped"));

    // Live revoke immediately denies CLI with uniform 404 (no ID probing).
    store.revoke(scope, "iput-vm");
    const denied = await runCliWithEnv(installed.cliPath, homeEnv, [
      "status",
      "iput-vm",
    ]);
    assert(denied.code !== 0);
    assert(denied.stderr.includes("404"));
    assert(denied.stderr.includes("Target not found"));

    // Verify lease close removes both socket and broker.json cleanly!
    await lease.close();
    for (const p of [lease.socketPath, lease.brokerPath!]) {
      let exists = true;
      try {
        await Deno.lstat(p);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) exists = false;
        else throw error;
      }
      assertEquals(exists, false, `expected ${p} to be removed on lease close`);
    }
  } finally {
    await lease.close();
    await broker.close();
    feature.close();
    db.close();
  }
});

test("GET /targets enforces independent status timeout when provider ignores abort, ignores late settlement, and deduplicates in-flight probes", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  let hungCalls = 0;
  let healthyCalls = 0;
  const abortedSignals: (AbortSignal | undefined)[] = [];
  const hungResolvers: Array<
    (status: { id: string; state: "running"; workspace: string }) => void
  > = [];
  let releaseHealthy!: () => void;
  let healthyGate: Promise<void> | undefined;

  const provider: TargetProvider = {
    kind: "hung-vm",
    validateConfig: (c) => Promise.resolve({ ...c }),
    workspaceOf: (c) => String(c.workspace ?? "/work"),
    status(target, signal) {
      if (target.id === "vm-hung") {
        hungCalls++;
        abortedSignals.push(signal);
        // Deliberately ignore abort signal to simulate a wedged provider.
        return new Promise((resolve) => {
          hungResolvers.push(resolve);
        });
      }
      healthyCalls++;
      return (healthyGate ?? Promise.resolve()).then(() => ({
        id: target.id,
        state: "running" as const,
        workspace: "/work",
      }));
    },
    async *exec() {
      yield { t: "exit", code: 0 };
    },
    sync: () => Promise.resolve({ bytes: 0, destination: "/work" }),
    async *pull() {},
  };

  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [provider]);
  const broker = new TargetBroker(feature, {
    statusCacheTtlMs: 0,
    statusConcurrency: 2,
    statusProbeTimeoutMs: 40,
    onError: () => {},
  });
  const scope = { kind: "program", id: "prog-hung" } as const;
  const root = await fixture();
  const home = join(root, "home");
  await Deno.mkdir(home, { recursive: true });
  const installed = await installTargets(home);
  const lease = await broker.open({ scope, directory: installed });

  try {
    store.upsert({
      id: "vm-hung",
      label: "Hung VM",
      provider: "hung-vm",
      config: { workspace: "/work" },
      capabilities: {},
    });
    store.upsert({
      id: "vm-ok",
      label: "OK VM",
      provider: "hung-vm",
      config: { workspace: "/work" },
      capabilities: {},
    });
    store.grant(scope, "vm-hung");
    store.grant(scope, "vm-ok");

    const fetchTargets = async () => {
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          unixHttpRequest(lease.socketPath, "GET", "/targets", {
            Authorization: `Bearer ${lease.token}`,
          }),
          new Promise<never>((_, reject) => {
            watchdog = setTimeout(
              () =>
                reject(
                  new Error(
                    "GET /targets hung waiting for abort-ignoring provider",
                  ),
                ),
              2_000,
            );
          }),
        ]);
      } finally {
        if (watchdog !== undefined) clearTimeout(watchdog);
      }
    };

    // 1. First GET /targets returns promptly on timeout even though provider ignores abort.
    const first = await fetchTargets();
    assertEquals(first.status, 200);
    const firstBody = JSON.parse(first.body) as {
      targets: Array<{ id: string; state: string }>;
    };
    const firstById = Object.fromEntries(
      firstBody.targets.map((t) => [t.id, t.state]),
    );
    assertEquals(firstById["vm-hung"], "unknown");
    assertEquals(firstById["vm-ok"], "running");
    assertEquals(hungCalls, 1);
    assertEquals(abortedSignals[0]?.aborted, true);

    // 2. Repeated GET /targets while hung probe is still unsettled does NOT spawn another probe.
    const second = await fetchTargets();
    assertEquals(second.status, 200);
    const secondBody = JSON.parse(second.body) as {
      targets: Array<{ id: string; state: string }>;
    };
    const secondById = Object.fromEntries(
      secondBody.targets.map((t) => [t.id, t.state]),
    );
    assertEquals(secondById["vm-hung"], "unknown");
    assertEquals(secondById["vm-ok"], "running");
    assertEquals(hungCalls, 1);

    // 3. Settling the late hung probe is ignored and clears the in-flight slot.
    hungResolvers[0]({ id: "vm-hung", state: "running", workspace: "/work" });
    await new Promise((r) => setTimeout(r, 10));

    // 4. Two concurrent GET /targets requests share one single-flight probe for vm-ok.
    const healthyBefore = healthyCalls;
    healthyGate = new Promise<void>((resolve) => {
      releaseHealthy = resolve;
    });
    const concurrentA = fetchTargets();
    const concurrentB = fetchTargets();
    await new Promise((r) => setTimeout(r, 20));
    while (hungResolvers.length < 2) {
      await new Promise((r) => setTimeout(r, 5));
    }
    hungResolvers[1]({ id: "vm-hung", state: "running", workspace: "/work" });
    releaseHealthy();
    const [resA, resB] = await Promise.all([concurrentA, concurrentB]);
    assertEquals(resA.status, 200);
    assertEquals(resB.status, 200);
    assertEquals(hungCalls, 2);
    assertEquals(healthyCalls, healthyBefore + 1);
  } finally {
    for (const r of hungResolvers) {
      r({ id: "vm-hung", state: "running", workspace: "/work" });
    }
    await lease.close();
    await broker.close();
    feature.close();
    db.close();
  }
});

test("GET /targets/:id/status redacts raw provider status detail and logs it host-side", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const rawVirshStderr =
    "error: failed to connect to the hypervisor qemu:///system /var/run/libvirt/libvirt-sock 10.20.30.40";
  let nextStatus: {
    state: "error" | "unknown" | "running";
    detail?: string;
  } = {
    state: "error",
    detail: rawVirshStderr,
  };
  const provider: TargetProvider = {
    kind: "detail-vm",
    validateConfig: (c) => Promise.resolve({ ...c }),
    workspaceOf: (c) => String(c.workspace ?? "/work"),
    status(target) {
      return Promise.resolve({
        id: target.id,
        state: nextStatus.state,
        workspace: "/work",
        ...(nextStatus.detail !== undefined
          ? { detail: nextStatus.detail }
          : {}),
      });
    },
    async *exec() {
      yield { t: "exit", code: 0 };
    },
    sync: () => Promise.resolve({ bytes: 0, destination: "/work" }),
    async *pull() {},
  };

  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [provider]);
  const scope = { kind: "program", id: "prog-detail" } as const;
  const caller: TargetBrokerCaller = { leaseID: "lease-detail", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();
  const logged: Array<{ context: string; error: unknown }> = [];
  const onError = (context: string, error: unknown) => {
    logged.push({ context, error });
  };

  try {
    store.upsert({
      id: "vm-err",
      label: "Err VM",
      provider: "detail-vm",
      config: { workspace: "/work" },
      capabilities: {},
    });
    store.grant(scope, "vm-err");

    // 1. Error state with raw virsh stderr -> safe public detail + host-side onError log.
    const errResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-err/status"),
      caller,
      feature,
      activeJobs,
      { onError },
    );
    assertEquals(errResp.status, 200);
    const errText = await errResp.text();
    const errBody = JSON.parse(errText);
    assertEquals(errBody.state, "error");
    assertEquals(errBody.detail, "Target reported an error");
    assert(!errText.includes("qemu:///"));
    assert(!errText.includes("/var/run/libvirt"));
    assert(!errText.includes("10.20.30.40"));
    assert(!errText.includes("failed to connect"));
    assertEquals(logged.length, 1);
    assertEquals(logged[0].context, "status-detail:vm-err");
    assert(String(logged[0].error).includes(rawVirshStderr));

    // 2. Unknown state with raw host detail -> safe public detail + host-side log.
    nextStatus = {
      state: "unknown",
      detail: "ssh: connect to host 192.168.122.77 port 22: No route to host",
    };
    const unknownResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-err/status"),
      caller,
      feature,
      activeJobs,
      { onError },
    );
    assertEquals(unknownResp.status, 200);
    const unknownText = await unknownResp.text();
    const unknownBody = JSON.parse(unknownText);
    assertEquals(unknownBody.state, "unknown");
    assertEquals(unknownBody.detail, "Target status is unavailable");
    assert(!unknownText.includes("192.168.122.77"));
    assertEquals(logged.length, 2);

    // 3. Running state with stray raw detail -> detail omitted, raw text logged host-side.
    nextStatus = {
      state: "running",
      detail: "debug: /home/user/.ssh/id_ed25519",
    };
    const runningResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-err/status"),
      caller,
      feature,
      activeJobs,
      { onError },
    );
    assertEquals(runningResp.status, 200);
    const runningBody = await runningResp.json();
    assertEquals(runningBody.state, "running");
    assertEquals("detail" in runningBody, false);
    assertEquals(logged.length, 3);

    // 4. Clean status without detail -> no detail field, no onError log.
    nextStatus = { state: "running" };
    const cleanResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-err/status"),
      caller,
      feature,
      activeJobs,
      { onError },
    );
    assertEquals(cleanResp.status, 200);
    const cleanBody = await cleanResp.json();
    assertEquals("detail" in cleanBody, false);
    assertEquals(logged.length, 3);
  } finally {
    feature.close();
    db.close();
  }
});
