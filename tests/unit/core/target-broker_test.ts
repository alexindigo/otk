// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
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
  rejectUnsupportedForkOverrides,
  TargetError,
  type TargetExecEvent,
  type TargetProvider,
  type TargetPullEvent,
  type TargetRecord,
  type TargetSnapshot,
} from "@otk/target-contract";
import { createDigitalOceanProvider } from "@otk/target-digitalocean";
import { installTargets } from "@otk/targets";
import { RpcRegistry } from "../../../core/mod.ts";
import {
  TargetsFeature,
  validatePoolForkOverrides,
} from "../../../core/features/targets.ts";
import {
  type ActiveTargetJob,
  answerTargetBrokerRequest,
  constantTimeEqual,
  createBoundedByteStream,
  formatBrokerError,
  hasActiveBrokerJob,
  isExpectedLimitError,
  mapBoundedConcurrency,
  ndjsonStream,
  sanitizeStreamEvent,
  TargetBroker,
  type TargetBrokerCaller,
  TargetStatusCache,
  verifyBrokerAuthorization,
  withConnectionClose,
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
    assertEquals(
      broker.grantedTargetsForScope(scope).map((target) => target.id),
      ["vm-missing-prov"],
    );
    assertEquals(
      broker.grantedTargetsForScope({ kind: "program", id: "other" }),
      [],
    );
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
    assertEquals(
      broker.grantedTargetsForScope(scope).map((target) => target.id).sort(),
      ["vm-1", "vm-missing-prov"],
    );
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
    await db.close();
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
    await db.close();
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
    await db.close();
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
    await db.close();
  }
});

function createFakePoolProvider(supportsOverrides = true) {
  let seq = 0;
  const live = new Map<
    string,
    {
      readonly instanceID: string;
      readonly installID: string;
      readonly externalRef: string;
      readonly workspace: string;
      readonly destroyMeta: Record<string, unknown>;
      readonly overrides?: Readonly<Record<string, unknown>>;
    }
  >();
  let execStarted: (() => void) | undefined;
  let execAborted = false;
  const provider: TargetProvider = {
    kind: "fake-pool-vm",
    descriptor: {
      kind: "fake-pool-vm",
      label: "Fake Pool VM",
      modes: ["static", "pool"],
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
        snapshots: { create: true },
      },
    },
    validateConfig(config) {
      return Promise.resolve({ ...config });
    },
    publicConfig(config) {
      const {
        workspace,
        dropletId,
        volumeId,
        volumeSnapshotId,
        region,
        mount,
      } = config;
      return {
        workspace,
        dropletId,
        volumeId,
        volumeSnapshotId,
        region,
        mount,
      };
    },
    snapshotCapabilitiesFor(config) {
      return config.volumeId ? { create: true } : undefined;
    },
    snapshots: {
      list: () => Promise.resolve([]),
      create: (_target, name) =>
        Promise.resolve({ id: "saved-volume-snapshot", name, state: "ready" }),
      revert: () => Promise.reject(new Error("Unsupported")),
      delete: () => Promise.reject(new Error("Unsupported")),
    },
    workspaceOf(config) {
      return String(config.workspace ?? "/home/tester/work");
    },
    status(target) {
      return Promise.resolve({
        id: target.id,
        state: "running",
        workspace: String(target.config.workspace ?? "/home/tester/work"),
      });
    },
    async *exec(target, input): AsyncIterable<TargetExecEvent> {
      if (input.argv[0] === "wait") {
        yield { t: "stdout", d: encodeBase64("waiting\n") };
        execStarted?.();
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            execAborted = true;
            resolve();
            return;
          }
          input.signal?.addEventListener("abort", () => {
            execAborted = true;
            resolve();
          }, { once: true });
        });
        yield {
          t: "error",
          code: "cancelled",
          message: "Target operation cancelled",
        };
        return;
      }
      yield {
        t: "stdout",
        d: encodeBase64(`fork=${target.id} cmd=${input.argv.join(" ")}\n`),
      };
      yield { t: "exit", code: 0 };
    },
    sync(_target, input) {
      return input.stream.cancel().then(() => ({
        bytes: 0,
        destination: "/work",
      }));
    },
    async *pull(): AsyncIterable<TargetPullEvent> {
      yield { t: "end", sha256: "0".repeat(64), size: 0 };
    },
    start() {
      return Promise.resolve();
    },
    stop() {
      return Promise.resolve();
    },
    pool: {
      ...(supportsOverrides ? { validateForkOverrides() {} } : {}),
      fork(pool, input) {
        if (!supportsOverrides) {
          rejectUnsupportedForkOverrides(pool.provider, input.overrides);
        }
        const externalRef = `pool-ext-${++seq}`;
        const workspace = typeof input.overrides?.workspace === "string"
          ? input.overrides.workspace
          : `/home/tester/forks/${input.instanceID}`;
        const destroyMeta = {
          provider: "fake-pool-vm",
          poolID: pool.id,
          instanceID: input.instanceID,
          installID: input.installID,
          externalRef,
        };
        live.set(externalRef, {
          instanceID: input.instanceID,
          installID: input.installID,
          externalRef,
          workspace,
          destroyMeta,
          overrides: input.overrides,
        });
        return Promise.resolve({
          externalRef,
          config: {
            workspace,
            externalRef,
            ...(input.overrides?.volumeSnapshot
              ? {
                dropletId: 42,
                volumeId: "test-volume",
                volumeSnapshotId: input.overrides.volumeSnapshot,
                region: input.overrides.region,
                mount: input.overrides.mount,
              }
              : {}),
          },
          destroyMeta,
        });
      },
      destroy(_destroyMeta, externalRef) {
        live.delete(externalRef);
        return Promise.resolve();
      },
      listManaged(_pool, installID) {
        return Promise.resolve(
          [...live.values()]
            .filter((entry) => entry.installID === installID)
            .map((entry) => ({
              instanceID: entry.instanceID,
              externalRef: entry.externalRef,
              destroyMeta: entry.destroyMeta,
            })),
        );
      },
    },
  };
  return {
    provider,
    live,
    get execAborted() {
      return execAborted;
    },
    resetExecAborted() {
      execAborted = false;
    },
    setOnExecStarted(fn: (() => void) | undefined) {
      execStarted = fn;
    },
  };
}

test("TargetBroker rejects unsupported fork overrides without consuming a one-slot pool", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const poolMock = createFakePoolProvider(false);
  const feature = new TargetsFeature(store, [poolMock.provider]);
  const scope = { kind: "program", id: "prog-a" } as const;
  const caller: TargetBrokerCaller = { leaseID: "lease-a", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();

  try {
    store.upsert({
      id: "dev-pool",
      label: "Dev Pool",
      provider: poolMock.provider.kind,
      mode: "pool",
      config: { maxInstances: 1 },
      capabilities: {},
    });
    store.grant(scope, "dev-pool");

    const rejected = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/dev-pool/fork", {
        method: "POST",
        body: JSON.stringify({ overrides: { image: "custom-image" } }),
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(rejected.status, 400);
    assertEquals((await rejected.json()).code, "invalid_request");

    const forksAfterRejection = store.listForks();
    const retry = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/dev-pool/fork", {
        method: "POST",
        body: "{}",
      }),
      caller,
      feature,
      activeJobs,
    );
    const fork = await retry.json();
    assertEquals(retry.status, 201, JSON.stringify(fork));
    assertEquals(forksAfterRejection, []);
    assertEquals(fork.state, "ready");
    assertEquals(store.listForks().map(({ id, state }) => ({ id, state })), [
      { id: fork.id, state: "ready" },
    ]);
  } finally {
    feature.close();
    await db.close();
  }
});

test("validatePoolForkOverrides delegates to DigitalOcean and rejects keys on fixed pools", () => {
  const pool: TargetRecord = {
    id: "dev-pool",
    label: "Dev Pool",
    provider: "digitalocean",
    mode: "pool",
    config: {
      apiTokenRef: "env:DO_API_TOKEN",
      image: "ubuntu-24-04-x64",
      size: "s-4vcpu-8gb",
      region: "sfo3",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/do_ed25519",
      sshKeyIds: "445566",
    },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const digitalOcean = createDigitalOceanProvider();
  validatePoolForkOverrides(digitalOcean.pool, pool, { image: 253973116 });
  const rejected = assertThrows(
    () =>
      validatePoolForkOverrides(digitalOcean.pool, pool, { sshKeyIds: "123" }),
    TargetError,
    "Unsupported DigitalOcean fork override: sshKeyIds",
  );
  assertEquals([rejected.code, rejected.status], ["invalid_request", 400]);

  const { provider } = createFakePoolProvider(false);
  const { pool: fixedCapability } = provider;
  assert(fixedCapability);
  const fixedPool = { ...pool, provider: provider.kind, config: {} };
  validatePoolForkOverrides(fixedCapability, fixedPool, undefined);
  validatePoolForkOverrides(fixedCapability, fixedPool, {});
  const rejectedFixed = assertThrows(
    () =>
      validatePoolForkOverrides(fixedCapability, fixedPool, {
        workspace: "/work",
        image: "custom-image",
      }),
    TargetError,
  );
  assertEquals([rejectedFixed.code, rejectedFixed.status], [
    "invalid_request",
    400,
  ]);
  assertEquals(
    rejectedFixed.safeMessage,
    'Pool provider "fake-pool-vm" does not support fork overrides: image, workspace',
  );
});

test("a failed fork retains its allocated volume for exact-ID cleanup", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const base = createFakePoolProvider().provider;
  const externalRef = "volume:fork-volume";
  const destroyMeta = { volumeId: "fork-volume", mount: "/work" };
  let destroyed = false;
  const feature = new TargetsFeature(store, [{
    ...base,
    pool: {
      fork(_pool, input) {
        input.recordDestroyMeta!(externalRef, destroyMeta);
        assertEquals(store.getFork(input.instanceID)?.state, "creating");
        assertEquals(store.getFork(input.instanceID)?.destroyMeta, destroyMeta);
        return Promise.reject(new Error("Droplet failed to provision"));
      },
      destroy(meta, ref) {
        assertEquals(meta, destroyMeta);
        assertEquals(ref, externalRef);
        destroyed = true;
        return Promise.resolve();
      },
    },
  }]);
  const scope = { kind: "program", id: "volume-test" } as const;
  try {
    store.upsert({
      id: "dev-pool",
      label: "Dev Pool",
      provider: base.kind,
      mode: "pool",
      config: { workspace: "/work" },
      capabilities: {},
    });
    store.grant(scope, "dev-pool");
    await assertRejects(
      () => feature.forkFromPool(scope, "dev-pool", {}),
      Error,
      "Droplet failed to provision",
    );
    const [failed] = store.listFailedForks();
    assertEquals(failed.externalRef, externalRef);
    assertEquals(failed.destroyMeta, destroyMeta);
    await feature.destroyFork(failed.id);
    assert(destroyed);
    assertEquals(store.getFork(failed.id), undefined);
  } finally {
    feature.close();
    await db.close();
  }
});

test("TargetBroker enforces unified resolveForCaller, cross-scope fork isolation, pool-revoke descendant job cancellation, and real Python CLI fork/list/exec/destroy round-trip", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const root = await fixture();
  const homeA = join(root, "home-a");
  const control = join(root, "otk");
  await Deno.mkdir(homeA, { recursive: true });
  await Deno.mkdir(control, { mode: 0o700 });

  const poolMock = createFakePoolProvider();
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [poolMock.provider]);
  const broker = new TargetBroker(feature, { onError: () => {} });

  const scopeA = { kind: "program", id: "prog-a" } as const;
  const scopeB = { kind: "program", id: "prog-b" } as const;

  store.upsert({
    id: "static-box",
    label: "Static Box",
    provider: "fake-pool-vm",
    mode: "static",
    config: { workspace: "/home/tester/static" },
    capabilities: { lifecycle: { start: true, stop: true } },
  });
  store.upsert({
    id: "dev-pool",
    label: "Dev Pool",
    provider: "fake-pool-vm",
    mode: "pool",
    config: {
      workspace: "/home/tester/base",
      maxInstances: 4,
      maxInstancesPerScope: 2,
      defaultTtlHours: 2,
      maxTtlHours: 8,
    },
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { create: true },
    },
  });
  store.grant(scopeA, "static-box");
  store.grant(scopeA, "dev-pool");
  store.grant(scopeB, "dev-pool");

  const activeJobs = new Map<string, ActiveTargetJob>();
  feature.addHooks({
    onRevoke: (scope, targetID) => {
      for (const active of activeJobs.values()) {
        if (
          active.operation !== "destroy" &&
          (active.targetID === targetID || active.poolID === targetID) &&
          active.scope.kind === scope.kind &&
          active.scope.id === scope.id
        ) {
          active.abort.abort();
        }
      }
    },
    onRemove: (targetID) => {
      for (const active of activeJobs.values()) {
        if (
          active.operation !== "destroy" &&
          (active.targetID === targetID || active.poolID === targetID)
        ) {
          active.abort.abort();
        }
      }
    },
  });

  const callerA: TargetBrokerCaller = { leaseID: "lease-a", scope: scopeA };
  const callerB: TargetBrokerCaller = { leaseID: "lease-b", scope: scopeB };

  const installedA = await installTargets(homeA);
  const leaseA = await broker.open({
    scope: scopeA,
    directory: installedA,
    stagingDir: control,
  });

  try {
    // Static targets reject fork (403) and destroy (403).
    const staticFork = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/static-box/fork", {
        method: "POST",
        body: "{}",
      }),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(staticFork.status, 403);

    const staticDestroy = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/static-box", { method: "DELETE" }),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(staticDestroy.status, 403);
    assertEquals((await staticDestroy.json()).code, "cannot_destroy_static");

    // Pool targets reject exec/status/start/stop/destroy (403) — agents can NEVER touch base VM!
    for (
      const req of [
        new Request("http://localhost/targets/dev-pool/status"),
        new Request("http://localhost/targets/dev-pool/start", {
          method: "POST",
        }),
        new Request("http://localhost/targets/dev-pool/exec", {
          method: "POST",
          body: JSON.stringify({ argv: ["echo", "nope"] }),
        }),
        new Request("http://localhost/targets/dev-pool", { method: "DELETE" }),
      ]
    ) {
      const resp = await answerTargetBrokerRequest(
        req,
        callerA,
        feature,
        activeJobs,
      );
      assertEquals(resp.status, 403);
    }

    for (
      const invalid of [
        "null",
        "true",
        "[]",
        "42",
        '"value"',
        '{"__proto__": {}}',
        '{"constructor": {}}',
        '{"prototype": {}}',
      ]
    ) {
      const response = await answerTargetBrokerRequest(
        new Request("http://localhost/targets/dev-pool/fork", {
          method: "POST",
          body: `{"overrides": ${invalid}}`,
        }),
        callerA,
        feature,
        activeJobs,
      );
      assertEquals(response.status, 400, invalid);
      assertEquals((await response.json()).code, "invalid_request", invalid);
    }
    assertEquals(poolMock.live.size, 0);
    assertEquals(store.listForks(), []);

    // An internal caller cannot bypass the override envelope check.
    const invalidOverride = await assertRejects(
      () =>
        feature.forkFromPool(scopeA, "dev-pool", {
          overrides: Object.create({ workspace: "/other" }),
        }),
      TargetError,
      "overrides must be a JSON object",
    );
    assertEquals([invalidOverride.code, invalidOverride.status], [
      "invalid_request",
      400,
    ]);
    assertEquals(store.listForks(), []);

    // Real Python CLI round-trip over Unix socket: fork -> list -> exec -> destroy!
    const homeEnv = { HOME: homeA };
    const help = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "fork",
      "--help",
    ]);
    assertEquals(help.code, 0, help.stderr);
    assert(help.stdout.includes("--override KEY=VALUE"));
    for (const args of [["--image", "--json"], ["--override=missing_equals"]]) {
      const invalid = await runCliWithEnv(installedA.cliPath, homeEnv, [
        "fork",
        "dev-pool",
        ...args,
      ]);
      assertEquals(invalid.code, 1, invalid.stderr);
      assert(invalid.stderr.includes("requires"));
    }
    assertEquals(store.listForks(), []);

    const forked = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "fork",
      "dev-pool",
      "cli-ephemeral",
      "--ttl-hours",
      "1",
      "--image",
      "253973116",
      "--size=c2-16vcpu-32gb-intel",
      "--region",
      "ams3",
      "--ssh-user=builder",
      "--workspace",
      "/home/builder/work",
      "--volume-snapshot",
      "warm-workspace",
      "--volume-size-gb=200",
      "--mount",
      "/home/builder/data",
      "--override",
      "networkType=private",
      "--override=port=2222",
      "--override=providerSetting=a=b",
      "--json",
    ]);
    assertEquals(forked.code, 0, forked.stderr);
    const forkedJson = JSON.parse(forked.stdout);
    assertMatch(forkedJson.id, /^f-[a-f0-9]{12}$/);
    assertEquals(forkedJson.poolID, "dev-pool");
    assertEquals(forkedJson.label, "cli-ephemeral");
    assertEquals(forkedJson.state, "ready");
    assertEquals(forkedJson.workspace, "/home/builder/work");
    const volume = {
      dropletId: 42,
      volumeId: "test-volume",
      volumeSnapshotId: "warm-workspace",
      region: "ams3",
      mount: "/home/builder/data",
    };
    for (const [field, value] of Object.entries(volume)) {
      assertEquals(forkedJson[field], value);
    }
    assert(typeof forkedJson.ttlExpiresAt === "number");
    assertEquals(poolMock.live.size, 1);
    assertEquals([...poolMock.live.values()][0].overrides, {
      image: "253973116",
      size: "c2-16vcpu-32gb-intel",
      region: "ams3",
      sshUser: "builder",
      workspace: "/home/builder/work",
      volumeSnapshot: "warm-workspace",
      volumeSizeGb: "200",
      mount: "/home/builder/data",
      networkType: "private",
      port: "2222",
      providerSetting: "a=b",
    });
    const status = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "status",
      forkedJson.id,
      "--json",
    ]);
    assertEquals(status.code, 0, status.stderr);
    assertEquals(JSON.parse(status.stdout), {
      id: forkedJson.id,
      state: "running",
      workspace: "/home/builder/work",
      ...volume,
    });
    const snapshot = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "snapshot",
      forkedJson.id,
      "create",
      "updated-workspace",
      "--json",
    ]);
    assertEquals(snapshot.code, 0, snapshot.stderr);
    assertEquals(JSON.parse(snapshot.stdout), {
      id: "saved-volume-snapshot",
      name: "updated-workspace",
      state: "ready",
    });

    const listed = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "list",
      "--json",
    ]);
    assertEquals(listed.code, 0, listed.stderr);
    const listedJson = JSON.parse(listed.stdout) as {
      targets: { id: string; mode: string; poolID?: string }[];
    };
    assertEquals(
      listedJson.targets.find((t) => t.id === "static-box")?.mode,
      "static",
    );
    assertEquals(
      listedJson.targets.find((t) => t.id === "dev-pool")?.mode,
      "pool",
    );
    const listedFork = listedJson.targets.find((t) => t.id === forkedJson.id);
    assertEquals(listedFork?.mode, "fork");
    assertEquals(listedFork?.poolID, "dev-pool");

    const execOut = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "exec",
      forkedJson.id,
      "--",
      "echo",
      "hello-fork",
    ]);
    assertEquals(execOut.code, 0, execOut.stderr);
    assertEquals(
      execOut.stdout,
      `fork=${forkedJson.id} cmd=echo hello-fork\n`,
    );

    // Cross-scope isolation: Scope B cannot see, status, exec, or destroy Scope A's fork!
    const listB = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      callerB,
      feature,
      activeJobs,
    );
    const listBJson = await listB.json() as { targets: { id: string }[] };
    assertEquals(
      listBJson.targets.some((t) => t.id === forkedJson.id),
      false,
    );

    for (
      const req of [
        new Request(`http://localhost/targets/${forkedJson.id}/status`),
        new Request(`http://localhost/targets/${forkedJson.id}/exec`, {
          method: "POST",
          body: JSON.stringify({ argv: ["echo", "steal"] }),
        }),
        new Request(`http://localhost/targets/${forkedJson.id}`, {
          method: "DELETE",
        }),
      ]
    ) {
      const resp = await answerTargetBrokerRequest(
        req,
        callerB,
        feature,
        activeJobs,
      );
      assertEquals(resp.status, 404);
    }

    // Destroy via CLI removes both external resource and DB row cleanly!
    const destroyed = await runCliWithEnv(installedA.cliPath, homeEnv, [
      "destroy",
      forkedJson.id,
      "--json",
    ]);
    assertEquals(destroyed.code, 0, destroyed.stderr);
    assertEquals(JSON.parse(destroyed.stdout), {
      id: forkedJson.id,
      destroyed: true,
      dropletId: 42,
      volumeId: "test-volume",
      dropletDeleted: true,
      volumeDeleted: true,
    });
    assertEquals(poolMock.live.size, 0);
    assertEquals(store.getFork(forkedJson.id), undefined);

    // Revoking parent pool grant hides child fork AND cancels in-flight descendant jobs on it!
    const fork2 = await feature.forkFromPool(scopeA, "dev-pool", {
      name: "Descendant Job Fork",
    });
    poolMock.resetExecAborted();
    const waitStarted = Promise.withResolvers<void>();
    poolMock.setOnExecStarted(() => waitStarted.resolve());
    const execResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${fork2.fork.id}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["wait"] }),
      }),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(execResp.status, 200);
    const reader = execResp.body!.getReader();
    // Pull initial job event + "waiting\n" stdout chunk so provider is actively waiting.
    await reader.read();
    await reader.read();
    await waitStarted.promise;

    // Revoke grant on parent pool -> hides child fork AND aborts descendant exec job!
    store.revoke(scopeA, "dev-pool");
    // Flush microtask notification queue so TargetsFeature fires onRevoke.
    await new Promise((r) => setTimeout(r, 25));
    const tailChunks: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      tailChunks.push(new TextDecoder().decode(value));
    }
    assertEquals(poolMock.execAborted, true);
    assert(tailChunks.join("").includes("cancelled"));

    const hiddenAfterRevoke = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${fork2.fork.id}/status`),
      callerA,
      feature,
      activeJobs,
    );
    assertEquals(hiddenAfterRevoke.status, 404);

    // Clean up fork2 via operator destroyFork.
    await feature.destroyFork(fork2.fork.id);
    assertEquals(poolMock.live.size, 0);
  } finally {
    await leaseA.close();
    await broker.close();
    feature.close();
    await db.close();
  }
});

test("expected 429 pool/scope limit errors log a concise single line via console.warn without stack-trace spam", async () => {
  const poolLimit = new TargetError(
    "pool_limit",
    "Pool already at maxInstances=1",
    { status: 429 },
  );
  const scopeLimit = new TargetError(
    "scope_limit",
    "Scope already at maxInstances=2",
    { status: 429 },
  );
  const apiErr = new TargetError("do_api_error", "DO 502", { status: 502 });
  const unexpected = new Error("unexpected boom");

  assertEquals(isExpectedLimitError(poolLimit), true);
  assertEquals(isExpectedLimitError(scopeLimit), true);
  assertEquals(isExpectedLimitError(apiErr), false);
  assertEquals(isExpectedLimitError(unexpected), false);
  assertEquals(isExpectedLimitError("pool_limit"), false);

  assertEquals(
    formatBrokerError("fork:do-pool", poolLimit),
    "target-broker fork:do-pool: Pool already at maxInstances=1",
  );
  assertEquals(
    formatBrokerError("fork:do-pool", "raw failure"),
    "target-broker fork:do-pool: raw failure",
  );

  const dir = await fixture();
  const db = new OtkDb(dir, [computeTargetsMigrations], { busyms: 5_000 });
  const store = new ComputeTargetsStore(db);
  const state = defaultFakeState({ failStatusWithTyped: poolLimit });
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const scope = { kind: "program", id: "prog-log" } as const;
  const caller: TargetBrokerCaller = { leaseID: "lease-log", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();

  store.upsert({
    id: "box-1",
    label: "Box 1",
    provider: "fake-vm",
    config: { workspace: "/home/tester/work" },
    capabilities: { lifecycle: { start: true, stop: true } },
  });
  store.grant(scope, "box-1");

  const origWarn = console.warn;
  const origError = console.error;
  const warnCalls: unknown[][] = [];
  const errorCalls: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnCalls.push(args);
  };
  console.error = (...args: unknown[]) => {
    errorCalls.push(args);
  };
  try {
    // 1. pool_limit (429) -> concise single-line console.warn, no console.error.
    const resp1 = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/box-1/status"),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(resp1.status, 429);
    assertEquals(warnCalls, [
      ["target-broker status:box-1: Pool already at maxInstances=1"],
    ]);
    assertEquals(errorCalls, []);

    // 2. scope_limit (429) -> concise single-line console.warn, no console.error.
    warnCalls.length = 0;
    state.failStatusWithTyped = scopeLimit;
    const resp2 = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/box-1/status"),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(resp2.status, 429);
    assertEquals(warnCalls, [
      ["target-broker status:box-1: Scope already at maxInstances=2"],
    ]);
    assertEquals(errorCalls, []);

    // 3. Unexpected Error -> full console.error with Error object, no console.warn.
    warnCalls.length = 0;
    state.failStatusWithTyped = undefined;
    state.failStatusWithRaw = "ssh transport exploded";
    const resp3 = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/box-1/status"),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(resp3.status, 500);
    assertEquals(warnCalls, []);
    assertEquals(errorCalls.length, 1);
    assertEquals(errorCalls[0][0], "target-broker status:box-1:");
    assert(errorCalls[0][1] instanceof Error);
  } finally {
    console.warn = origWarn;
    console.error = origError;
    feature.close();
    await db.close();
  }
});

test("GET /targets exposes pool capacity + provider, and otk-target list/fork support multi-pool 429 fallback, non-429 fast-fail, and --wait retry", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const root = await fixture();
  const home = join(root, "home");
  await Deno.mkdir(home, { recursive: true });

  const poolMock = createFakePoolProvider();
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [poolMock.provider]);
  let onLimitHit: (() => void) | undefined;
  const broker = new TargetBroker(feature, {
    onError: (_context, error) => {
      if (isExpectedLimitError(error)) {
        onLimitHit?.();
      }
    },
  });
  const scope = { kind: "program", id: "prog-sched" } as const;

  store.upsert({
    id: "static-box",
    label: "Static Box",
    provider: "fake-pool-vm",
    mode: "static",
    config: { workspace: "/home/tester/static" },
    capabilities: {},
  });
  store.upsert({
    id: "pool-primary",
    label: "Primary Pool",
    provider: "fake-pool-vm",
    mode: "pool",
    config: {
      workspace: "/home/tester/primary",
      maxInstances: 1,
      maxInstancesPerScope: 1,
    },
    capabilities: {},
  });
  store.upsert({
    id: "pool-fallback",
    label: "Fallback Pool",
    provider: "fake-pool-vm",
    mode: "pool",
    config: {
      workspace: "/home/tester/fallback",
      maxInstances: 2,
      maxInstancesPerScope: 1,
    },
    capabilities: {},
  });
  store.grant(scope, "static-box");
  store.grant(scope, "pool-primary");
  store.grant(scope, "pool-fallback");

  const installed = await installTargets(home);
  const lease = await broker.open({ scope, directory: installed });
  const homeEnv = { HOME: home };

  try {
    // 1. Help documents comma-separated pools and --wait [SECONDS].
    const help = await runCliWithEnv(installed.cliPath, homeEnv, [
      "fork",
      "--help",
    ]);
    assertEquals(help.code, 0, help.stderr);
    assert(help.stdout.includes("<pool>[,<pool2>,...]"));
    assert(help.stdout.includes("--wait [SECONDS]"));

    // 2. Initial list: JSON includes provider + capacity; tabular shows pool (active/max).
    const initialJsonOut = await runCliWithEnv(installed.cliPath, homeEnv, [
      "list",
      "--json",
    ]);
    assertEquals(initialJsonOut.code, 0, initialJsonOut.stderr);
    const initialJson = JSON.parse(initialJsonOut.stdout) as {
      targets: Array<{
        id: string;
        provider?: string;
        mode: string;
        capacity?: { active: number; max: number; available: number };
      }>;
    };
    const staticEntry = initialJson.targets.find((t) => t.id === "static-box");
    assertEquals(staticEntry?.provider, "fake-pool-vm");
    assertEquals(staticEntry?.capacity, undefined);

    const primaryEntry = initialJson.targets.find((t) =>
      t.id === "pool-primary"
    );
    assertEquals(primaryEntry?.provider, "fake-pool-vm");
    assertEquals(primaryEntry?.capacity, { active: 0, max: 1, available: 1 });

    const fallbackEntry = initialJson.targets.find((t) =>
      t.id === "pool-fallback"
    );
    assertEquals(fallbackEntry?.provider, "fake-pool-vm");
    assertEquals(fallbackEntry?.capacity, { active: 0, max: 2, available: 2 });

    const initialTable = await runCliWithEnv(installed.cliPath, homeEnv, [
      "list",
    ]);
    assertEquals(initialTable.code, 0, initialTable.stderr);
    assert(
      initialTable.stdout.includes("pool-primary\tPrimary Pool\tpool (0/1)"),
    );
    assert(
      initialTable.stdout.includes("pool-fallback\tFallback Pool\tpool (0/2)"),
    );

    // 3. Fill pool-primary (1/1) via comma-separated fork list.
    const firstFork = await runCliWithEnv(installed.cliPath, homeEnv, [
      "fork",
      "pool-primary,pool-fallback",
      "job-1",
      "--json",
    ]);
    assertEquals(firstFork.code, 0, firstFork.stderr);
    const fork1 = JSON.parse(firstFork.stdout) as {
      id: string;
      poolID: string;
    };
    assertEquals(fork1.poolID, "pool-primary");

    // 4. Second fork spills over to pool-fallback on 429 pool_limit.
    const secondFork = await runCliWithEnv(installed.cliPath, homeEnv, [
      "fork",
      "pool-primary,pool-fallback",
      "job-2",
      "--json",
    ]);
    assertEquals(secondFork.code, 0, secondFork.stderr);
    const fork2 = JSON.parse(secondFork.stdout) as {
      id: string;
      poolID: string;
    };
    assertEquals(fork2.poolID, "pool-fallback");

    // Verify updated capacity in both tabular and JSON list output.
    const busyTable = await runCliWithEnv(installed.cliPath, homeEnv, ["list"]);
    assertEquals(busyTable.code, 0, busyTable.stderr);
    assert(busyTable.stdout.includes("pool-primary\tPrimary Pool\tpool (1/1)"));
    assert(
      busyTable.stdout.includes("pool-fallback\tFallback Pool\tpool (1/2)"),
    );

    const busyJsonOut = await runCliWithEnv(installed.cliPath, homeEnv, [
      "list",
      "--json",
    ]);
    assertEquals(busyJsonOut.code, 0, busyJsonOut.stderr);
    const busyJson = JSON.parse(busyJsonOut.stdout) as {
      targets: Array<{
        id: string;
        capacity?: { active: number; max: number; available: number };
      }>;
    };
    assertEquals(
      busyJson.targets.find((t) => t.id === "pool-primary")?.capacity,
      { active: 1, max: 1, available: 0 },
    );
    assertEquals(
      busyJson.targets.find((t) => t.id === "pool-fallback")?.capacity,
      { active: 1, max: 2, available: 1 },
    );

    // 5. All pools at limit (pool_limit on primary, scope_limit on fallback) without --wait exits 1.
    const exhausted = await runCliWithEnv(installed.cliPath, homeEnv, [
      "fork",
      "pool-primary,pool-fallback",
      "job-3",
    ]);
    assertEquals(exhausted.code, 1);
    assert(exhausted.stderr.includes("HTTP 429"));
    assert(exhausted.stderr.includes("Scope instance limit"));

    // 6. --wait retries until a fork is destroyed and then succeeds on the freed pool.
    const firstLimitSeen = Promise.withResolvers<void>();
    let limitHits = 0;
    onLimitHit = () => {
      limitHits++;
      if (limitHits >= 2) {
        firstLimitSeen.resolve();
      }
    };
    const waitingPromise = runCliWithEnv(
      installed.cliPath,
      { ...homeEnv, OTK_TARGETS_WAIT_INTERVAL: "0.01" },
      [
        "fork",
        "pool-primary,pool-fallback",
        "waited-job",
        "--wait",
        "30",
        "--json",
      ],
    );
    await firstLimitSeen.promise;
    onLimitHit = undefined;
    await feature.destroyFork(fork1.id);

    const waitedOut = await waitingPromise;
    assertEquals(waitedOut.code, 0, waitedOut.stderr);
    const fork3 = JSON.parse(waitedOut.stdout) as {
      id: string;
      poolID: string;
      label: string;
    };
    assertEquals(fork3.poolID, "pool-primary");
    assertEquals(fork3.label, "waited-job");

    // 7. Non-429 error (404 missing pool) fails fast without falling through to a free pool.
    await feature.destroyFork(fork2.id);
    const liveBeforeFastFail = poolMock.live.size;
    const fastFail = await runCliWithEnv(installed.cliPath, homeEnv, [
      "fork",
      "missing-pool,pool-fallback",
      "should-not-create",
    ]);
    assertEquals(fastFail.code, 1);
    assert(fastFail.stderr.includes("HTTP 404"));
    assertEquals(poolMock.live.size, liveBeforeFastFail);

    // Clean up remaining fork.
    await feature.destroyFork(fork3.id);
    assertEquals(poolMock.live.size, 0);
  } finally {
    await lease.close();
    await broker.close();
    feature.close();
    await db.close();
  }
});

test("oversized sync aborts cleanly without draining request body, sends Connection: close, and otk-target stops early", async () => {
  // 1. Unit check: createBoundedByteStream releases source lock without cancelling source by default
  // (avoids Deno 2.9.6 Hyper unbounded body-drain spin on the main event loop).
  let sourceCancelled = false;
  const rawSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.enqueue(new Uint8Array(10));
      controller.close();
    },
    cancel() {
      sourceCancelled = true;
    },
  });
  const boundedDefault = createBoundedByteStream(rawSource, 15);
  const bReader = boundedDefault.getReader();
  const firstChunk = await bReader.read();
  assertEquals(firstChunk.value?.byteLength, 10);
  await assertRejects(
    () => bReader.read(),
    TargetError,
    "Sync payload exceeds limit of 15 bytes",
  );
  bReader.releaseLock();
  assertEquals(sourceCancelled, false);
  assertEquals(rawSource.locked, false);

  // Explicit cancelSource: true still cancels non-HTTP upstream sources.
  let optInCancelled = false;
  const optInSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(20));
      controller.enqueue(new Uint8Array(20));
    },
    cancel() {
      optInCancelled = true;
    },
  });
  const boundedCancel = createBoundedByteStream(optInSource, 15, {
    cancelSource: true,
  });
  const optReader = boundedCancel.getReader();
  await assertRejects(
    () => optReader.read(),
    TargetError,
    "Sync payload exceeds limit of 15 bytes",
  );
  optReader.releaseLock();
  assertEquals(optInCancelled, true);
  assertEquals(optInSource.locked, false);

  // withConnectionClose sets Connection: close while preserving status, headers, and body.
  const closed = withConnectionClose(
    new Response('{"error":"too large"}\n', {
      status: 413,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
  );
  assertEquals(closed.status, 413);
  assertEquals(closed.headers.get("connection"), "close");
  assertEquals(
    closed.headers.get("content-type"),
    "application/json; charset=utf-8",
  );
  assertEquals(await closed.text(), '{"error":"too large"}\n');

  // 2. Content-Length fast-reject returns 413 with Connection: close and does not cancel body.
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const state = defaultFakeState();
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const scope = { kind: "program", id: "prog-sync-abort" } as const;
  const maxBytes = 512 * 1024; // 512 KiB
  const broker = new TargetBroker(feature, {
    defaultSyncMaxBytes: maxBytes,
    onError: () => {},
  });
  store.upsert({
    id: "sync-vm",
    label: "Sync VM",
    provider: "fake-vm",
    config: { workspace: "/home/tester/work" },
    capabilities: {},
  });
  store.grant(scope, "sync-vm");

  let clBodyCancelled = false;
  const clReq = new Request("http://localhost/targets/sync-vm/sync", {
    method: "POST",
    headers: { "content-length": String(maxBytes + 1) },
    body: new ReadableStream<Uint8Array>({
      cancel() {
        clBodyCancelled = true;
      },
    }),
  });
  const clResp = await answerTargetBrokerRequest(
    clReq,
    { leaseID: "lease-cl", scope },
    feature,
    new Map(),
    { defaultSyncMaxBytes: maxBytes, onError: () => {} },
  );
  assertEquals(clResp.status, 413);
  assertEquals(clResp.headers.get("connection"), "close");
  assertEquals(clBodyCancelled, false);

  // 3. Real Unix socket broker + Python otk-target sync with a 16 MiB file against a 512 KiB limit:
  // client must stop early on 413 (well below 16 MiB) and receive Connection: close + 413 message.
  const tmpRoot = await Deno.makeTempDir({ prefix: "otk-sync-abort-" });
  const home = join(tmpRoot, "home");
  await Deno.mkdir(home, { recursive: true });
  const installed = await installTargets(home);
  const lease = await broker.open({ scope, directory: installed });
  try {
    // 3a. Direct chunked probe verifying Connection: close and no drain-spin.
    const probeOut = await new Deno.Command("/usr/bin/python3", {
      args: [
        "-c",
        `
import http.client, select, socket, sys, time
sock_path, token = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(5.0)
s.connect(sock_path)
s.sendall(
    f"POST /targets/sync-vm/sync HTTP/1.1\\r\\nHost: localhost\\r\\n"
    f"Authorization: Bearer {token}\\r\\n"
    f"Transfer-Encoding: chunked\\r\\n\\r\\n".encode()
)
chunk = b"A" * 65536
frame = f"{len(chunk):x}\\r\\n".encode() + chunk + b"\\r\\n"
sent = 0
early = False
s.setblocking(False)
for _ in range(512):  # up to 32 MiB if server kept draining
    rlist, wlist, _ = select.select([s], [s], [], 5.0)
    if rlist:
        early = True
        break
    if not wlist:
        raise RuntimeError("timed out")
    off = 0
    while off < len(frame):
        rlist, wlist, _ = select.select([s], [s], [], 5.0)
        if rlist:
            early = True
            break
        try:
            n = s.send(frame[off:])
            off += n
        except BlockingIOError:
            continue
    if early:
        break
    sent += len(chunk)
s.settimeout(5.0)
resp = s.recv(4096).decode("utf-8", "replace")
s.close()
print(f"early={early} sent={sent}")
print(resp)
assert early, f"expected early 413 response, sent={sent}"
assert sent < 8 * 1024 * 1024, f"server kept draining too much: sent={sent}"
assert "413" in resp.splitlines()[0], resp
assert "connection: close" in resp.lower(), resp
`,
        lease.socketPath,
        lease.token,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      probeOut.code,
      0,
      `probe failed:\nstdout:\n${
        new TextDecoder().decode(probeOut.stdout)
      }\nstderr:\n${new TextDecoder().decode(probeOut.stderr)}`,
    );

    // 3b. Real otk-target CLI syncing a 16 MiB directory against 512 KiB limit exits cleanly with 413.
    const bigDir = join(home, "big-sync");
    await Deno.mkdir(bigDir, { recursive: true });
    await Deno.writeFile(
      join(bigDir, "blob.bin"),
      new Uint8Array(16 * 1024 * 1024).fill(0x55),
    );
    const homeEnv = {
      HOME: home,
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
    };
    const cliRes = await runCliWithEnv(installed.cliPath, homeEnv, [
      "sync",
      "sync-vm",
      bigDir,
    ]);
    assertEquals(cliRes.code, 1);
    assert(
      cliRes.stderr.includes("413") && cliRes.stderr.includes("limit"),
      `expected clean 413 limit error from otk-target sync, got: ${cliRes.stderr}`,
    );

    // 3c. Broker remains healthy and responsive immediately afterwards.
    const ready = await unixHttpRequest(lease.socketPath, "GET", "/ready", {
      Authorization: `Bearer ${lease.token}`,
    });
    assertEquals(ready.status, 200);
  } finally {
    await lease.close();
    await broker.close();
    feature.close();
    await db.close();
    await Deno.remove(tmpRoot, { recursive: true }).catch(() => {});
  }
});

test("TargetBroker slides fork idle TTL on exec/sync/pull/snapshot/start, leaves status/stop non-renewing, and reports active jobs", async () => {
  const scope = { kind: "program", id: "prog-ttl-slide" } as const;
  const activeMap = new Map<string, ActiveTargetJob>([
    [
      "j-destroy",
      {
        id: "j-destroy",
        leaseID: "l1",
        scope,
        targetID: "f-11111111",
        operation: "destroy",
        abort: new AbortController(),
      },
    ],
    [
      "j-exec",
      {
        id: "j-exec",
        leaseID: "l1",
        scope,
        targetID: "f-22222222",
        operation: "exec",
        abort: new AbortController(),
      },
    ],
  ]);
  assertEquals(hasActiveBrokerJob(activeMap, "f-11111111"), false);
  assertEquals(hasActiveBrokerJob(activeMap, "f-22222222"), true);
  assertEquals(hasActiveBrokerJob(activeMap, "f-33333333"), false);

  let now = 30_000_000;
  const dir = await fixture();
  const db = new OtkDb(dir, [computeTargetsMigrations], { busyms: 5_000 });
  const store = new ComputeTargetsStore(db, () => now);
  const state = defaultFakeState();
  const baseProvider = createFakeProvider(state);
  const poolProvider: TargetProvider = {
    ...baseProvider,
    descriptor: {
      ...baseProvider.descriptor,
      modes: ["static", "pool"],
    },
    pool: {
      fork(_pool, input) {
        return Promise.resolve({
          externalRef: `ext-${input.instanceID}`,
          config: { workspace: `/home/tester/forks/${input.instanceID}` },
          destroyMeta: { provider: "fake-vm", instanceID: input.instanceID },
        });
      },
      destroy() {
        return Promise.resolve();
      },
    },
  };
  const feature = new TargetsFeature(store, [poolProvider]);
  const caller: TargetBrokerCaller = { leaseID: "lease-slide", scope };
  const activeJobs = new Map<string, ActiveTargetJob>();

  store.upsert({
    id: "work-pool",
    label: "Work Pool",
    provider: "fake-vm",
    mode: "pool",
    config: {
      workspace: "/home/tester/base",
      defaultTtlHours: 2,
      maxTtlHours: 8,
    },
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: true, delete: true },
    },
  });
  store.grant(scope, "work-pool");

  try {
    const forked = await feature.forkFromPool(scope, "work-pool");
    const forkID = forked.fork.id;
    const ttlMs = 2 * 3_600_000;
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + ttlMs);

    // 1. status probe does NOT slide TTL.
    now += 30 * 60_000;
    const statusResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/status`),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(statusResp.status, 200);
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, 30_000_000 + ttlMs);

    // 2. exec slides TTL forward past initial window.
    now += 60 * 60_000; // t0 + 1.5h
    const execResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["echo", "hi"] }),
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(execResp.status, 200);
    await execResp.text();
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + ttlMs);

    // 3. sync slides TTL forward again (now past the original 2h mark!).
    now += 60 * 60_000; // t0 + 2.5h
    const syncResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/sync`, {
        method: "POST",
        body: new Uint8Array([1, 2, 3, 4]),
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(syncResp.status, 200);
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + ttlMs);

    // 4. pull slides TTL forward.
    now += 30 * 60_000;
    const pullResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/pull?path=out.txt`),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(pullResp.status, 200);
    await pullResp.text();
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + ttlMs);

    // 5. snapshot list/create slides TTL forward.
    now += 30 * 60_000;
    const snapResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/snapshots`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "cp1" }),
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(snapResp.status, 201);
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + ttlMs);

    // 6. start slides TTL forward; stop does NOT slide TTL.
    now += 30 * 60_000;
    const startResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/start`, {
        method: "POST",
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(startResp.status, 200);
    const afterStartExpiry = now + ttlMs;
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, afterStartExpiry);

    now += 30 * 60_000;
    const stopResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/stop`, {
        method: "POST",
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(stopResp.status, 200);
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, afterStartExpiry);
  } finally {
    feature.close();
    await db.close();
  }
});
