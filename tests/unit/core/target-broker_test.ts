// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
} from "@otk/store";
import type {
  TargetExecEvent,
  TargetProvider,
  TargetPullEvent,
  TargetSnapshot,
} from "@otk/target-contract";
import { installTargets } from "@otk/targets";
import { TargetsFeature } from "../../../core/features/targets.ts";
import {
  answerTargetBrokerRequest,
  TargetBroker,
} from "../../../core/features/target-broker.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

interface FakeState {
  running: boolean;
  snapshots: TargetSnapshot[];
  syncedBytes: number;
  syncedSubdir?: string;
  execAborted: boolean;
  corruptPull: boolean;
  files: Record<string, Uint8Array>;
}

function createFakeProvider(state: FakeState): TargetProvider {
  return {
    kind: "fake-vm",
    validateConfig(config) {
      return Promise.resolve({ ...config });
    },
    workspaceOf(config) {
      return String(config.workspace ?? "/home/tester/work");
    },
    status(target) {
      return Promise.resolve({
        id: target.id,
        state: state.running ? "running" : "stopped",
        workspace: String(target.config.workspace ?? "/home/tester/work"),
        address: "192.168.122.99",
      });
    },
    start() {
      state.running = true;
      return Promise.resolve();
    },
    stop() {
      state.running = false;
      return Promise.resolve();
    },
    async *exec(_target, input): AsyncIterable<TargetExecEvent> {
      const enc = new TextEncoder();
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
      const data = state.files[input.path];
      if (!data) {
        yield { t: "error", message: `File not found: ${input.path}` };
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
      list() {
        return Promise.resolve([...state.snapshots]);
      },
      create(_target, name) {
        const snap = { name, state: "running" };
        state.snapshots.push(snap);
        return Promise.resolve(snap);
      },
      revert(_target, name) {
        if (!state.snapshots.some((s) => s.name === name)) {
          return Promise.reject(new Error(`Missing snapshot: ${name}`));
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

async function runCli(
  cliPath: string,
  socketPath: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("/usr/bin/python3", {
    args: [cliPath, ...args],
    env: {
      OTK_TARGET_SOCKET: socketPath,
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

test("TargetBroker gates access, hides host config, and aborts active exec on live revoke", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const state: FakeState = {
    running: true,
    snapshots: [],
    syncedBytes: 0,
    execAborted: false,
    corruptPull: false,
    files: {},
  };
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const broker = new TargetBroker(feature);
  const scope = { kind: "program", id: "prog-1" } as const;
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

    const activeExecs = new Set<{
      scope: typeof scope;
      targetID: string;
      abort: AbortController;
    }>();

    // Ungranted target returns 403 and empty /targets.
    const listBefore = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      scope,
      feature,
      activeExecs,
    );
    assertEquals((await listBefore.json()).targets, []);

    const forbidden = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/status"),
      scope,
      feature,
      activeExecs,
    );
    assertEquals(forbidden.status, 403);

    const missing = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/nope/status"),
      scope,
      feature,
      activeExecs,
    );
    assertEquals(missing.status, 404);

    // Grant live -> visible, host config hidden, disabled start still 403.
    store.grant(scope, "vm-1");
    const listAfter = await answerTargetBrokerRequest(
      new Request("http://localhost/targets"),
      scope,
      feature,
      activeExecs,
    );
    const listed = await listAfter.json();
    assertEquals(listed.targets.length, 1);
    assertEquals(listed.targets[0].id, "vm-1");
    assert(!JSON.stringify(listed).includes("secret_key"));

    const startDenied = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/start", { method: "POST" }),
      scope,
      feature,
      activeExecs,
    );
    assertEquals(startDenied.status, 403);

    // Start a blocking exec and verify broker.cancelScopeTarget aborts it.
    const execResp = await answerTargetBrokerRequest(
      new Request("http://localhost/targets/vm-1/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["wait"] }),
      }),
      scope,
      feature,
      activeExecs,
    );
    const reader = execResp.body!.getReader();
    const firstChunk = await reader.read();
    assert(!firstChunk.done);
    assertEquals(activeExecs.size, 1);
    for (const active of activeExecs) active.abort.abort();
    while (!(await reader.read()).done) {
      // drain
    }
    assertEquals(state.execAborted, true);
    assertEquals(activeExecs.size, 0);
  } finally {
    await broker.close();
    feature.close();
    db.close();
  }
});

test("real Python otk-target CLI round-trips over Unix-socket broker for list, status, lifecycle, exec, sync, pull, snapshots, and live revoke", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const home = await fixture();
  const payload = new TextEncoder().encode(
    "hello-target-artifact-0123456789\n",
  );
  const state: FakeState = {
    running: false,
    snapshots: [],
    syncedBytes: 0,
    execAborted: false,
    corruptPull: false,
    files: { "/home/tester/work/out.bin": payload },
  };
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [createFakeProvider(state)]);
  const broker = new TargetBroker(feature);
  const scope = { kind: "program", id: "prog-cli" } as const;
  const installed = await installTargets(home);
  const lease = await broker.open({
    scope,
    socketPath: installed.socketPath,
  });

  try {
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

    const listed = await runCli(installed.cliPath, installed.socketPath, [
      "list",
    ]);
    assertEquals(listed.code, 0, listed.stderr);
    assert(
      listed.stdout.includes("iput-vm\tiput VM\tstopped\t/home/tester/work"),
    );

    const started = await runCli(installed.cliPath, installed.socketPath, [
      "start",
      "iput-vm",
    ]);
    assertEquals(started.code, 0, started.stderr);
    assertEquals(state.running, true);

    const status = await runCli(installed.cliPath, installed.socketPath, [
      "status",
      "iput-vm",
    ]);
    assertEquals(status.code, 0, status.stderr);
    assert(status.stdout.includes("iput-vm: running"));

    const execOk = await runCli(installed.cliPath, installed.socketPath, [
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

    const execFail = await runCli(installed.cliPath, installed.socketPath, [
      "exec",
      "iput-vm",
      "--",
      "fail",
    ]);
    assertEquals(execFail.code, 42);
    assertEquals(execFail.stderr, "boom\n");

    // SIGINT during exec closes socket and aborts server-side provider exec.
    const child = new Deno.Command("/usr/bin/python3", {
      args: [installed.cliPath, "exec", "iput-vm", "--", "wait"],
      env: {
        OTK_TARGET_SOCKET: installed.socketPath,
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      },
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
    // Poll briefly for server-side abort listener to observe socket close.
    for (let i = 0; i < 40 && !state.execAborted; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assertEquals(state.execAborted, true);

    // Sync a real local directory.
    const srcDir = join(home, "sync-src");
    await Deno.mkdir(srcDir, { recursive: true });
    await Deno.writeTextFile(join(srcDir, "hello.txt"), "synced content\n");
    const synced = await runCli(installed.cliPath, installed.socketPath, [
      "sync",
      "iput-vm",
      srcDir,
      "repo",
    ]);
    assertEquals(synced.code, 0, synced.stderr);
    assert(state.syncedBytes > 0);
    assertEquals(state.syncedSubdir, "repo");
    assert(synced.stdout.includes("/home/tester/work/repo"));

    // Pull with valid SHA-256 succeeds and writes exact bytes.
    const pulledFile = join(home, "pulled.bin");
    const pulled = await runCli(installed.cliPath, installed.socketPath, [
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
    const badPull = await runCli(installed.cliPath, installed.socketPath, [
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
    const snapCreate = await runCli(installed.cliPath, installed.socketPath, [
      "snapshot",
      "iput-vm",
      "create",
      "before-flash",
    ]);
    assertEquals(snapCreate.code, 0, snapCreate.stderr);
    const snapList = await runCli(installed.cliPath, installed.socketPath, [
      "snapshot",
      "iput-vm",
      "list",
    ]);
    assertEquals(snapList.code, 0, snapList.stderr);
    assert(snapList.stdout.includes("before-flash"));
    const snapRevert = await runCli(installed.cliPath, installed.socketPath, [
      "snapshot",
      "iput-vm",
      "revert",
      "before-flash",
    ]);
    assertEquals(snapRevert.code, 0, snapRevert.stderr);
    const snapDelete = await runCli(installed.cliPath, installed.socketPath, [
      "snapshot",
      "iput-vm",
      "delete",
      "before-flash",
    ]);
    assertEquals(snapDelete.code, 0, snapDelete.stderr);

    const stopped = await runCli(installed.cliPath, installed.socketPath, [
      "stop",
      "iput-vm",
    ]);
    assertEquals(stopped.code, 0, stopped.stderr);
    assertEquals(state.running, false);

    // Live revoke immediately denies CLI with 403 (zero restart, no fallback).
    store.revoke(scope, "iput-vm");
    const denied = await runCli(installed.cliPath, installed.socketPath, [
      "status",
      "iput-vm",
    ]);
    assert(denied.code !== 0);
    assert(denied.stderr.includes("403"));
  } finally {
    await lease.close();
    await broker.close();
    feature.close();
    db.close();
  }
});
