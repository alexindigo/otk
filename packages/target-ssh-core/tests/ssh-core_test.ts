// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import {
  BoundedAsyncQueue,
  buildHardenedSshArgs,
  buildRemoteExecCommand,
  buildRemotePullCommand,
  buildRemoteSyncScript,
  buildRemoteWindowsExecScript,
  buildRemoteWindowsStdinBootstrapCommand,
  buildRemoteWindowsSyncScript,
  buildSshEnv,
  createJobNonce,
  decodeRemotePosixScript,
  decodeRemotePowerShellScript,
  encodeRemotePosixScript,
  encodeRemotePowerShellScript,
  formatWindowsBatchArgs,
  KnownHostsStore,
  parseExitTrailer,
  psQuote,
  quoteWindowsBatchArg,
  quoteWindowsCommandLineArg,
  readBoundedStderr,
  resolveGuestSubdir,
  shellQuote,
  SSH_MAX_COMMAND_BYTES,
  sshExec,
  type SshProcess,
  sshPull,
  sshSync,
  StderrTrailerFilter,
  terminateSyncProcess,
  validateKnownHostsKey,
  validateSshEnvKey,
  validateSshHost,
  validateSshUser,
  validateWorkspacePath,
  WINDOWS_SSH_MAX_COMMAND_CHARS,
} from "../mod.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function extractNonce(wrapped: string): string {
  const script = decodeRemotePosixScript(wrapped);
  assert(script, "expected base64-wrapped remote script");
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script);
  assert(match, "expected otk_nonce in script");
  return match[1];
}

function pairPresent(
  args: readonly string[],
  flag: string,
  val: string,
): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === val) return true;
  }
  return false;
}

Deno.test("buildHardenedSshArgs emits all required hardening flags and key/host-key options", () => {
  const args = buildHardenedSshArgs({
    host: "192.168.122.10",
    sshUser: "tester",
    port: 2222,
    sshKeyPath: "/home/user/.ssh/otk_ed25519",
    knownHostsFile: "/var/lib/otk/known-hosts/vm-1",
    hostKeyPolicy: "strict",
    remoteCommand: "true",
  });

  assert(pairPresent(args, "-F", "/dev/null"));
  assert(args.includes("-T"));
  assert(args.includes("-x"));
  assert(args.includes("-a"));
  assert(pairPresent(args, "-e", "none"));
  for (
    const opt of [
      "BatchMode=yes",
      "ForwardAgent=no",
      "ClearAllForwardings=yes",
      "ControlMaster=no",
      "ControlPath=none",
      "PermitLocalCommand=no",
      "UpdateHostKeys=no",
      "CheckHostIP=no",
      "GlobalKnownHostsFile=/dev/null",
      "PreferredAuthentications=publickey",
      "PasswordAuthentication=no",
      "KbdInteractiveAuthentication=no",
      "ConnectTimeout=15",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=3",
      "LogLevel=ERROR",
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
      "StrictHostKeyChecking=yes",
      "UserKnownHostsFile=/var/lib/otk/known-hosts/vm-1",
    ]
  ) {
    assert(pairPresent(args, "-o", opt), `missing -o ${opt}`);
  }
  assert(pairPresent(args, "-i", "/home/user/.ssh/otk_ed25519"));
  assert(pairPresent(args, "-p", "2222"));
  assertEquals(args.slice(-5), [
    "-l",
    "tester",
    "--",
    "192.168.122.10",
    "true",
  ]);
});

Deno.test("buildHardenedSshArgs places -l user -- host remoteCommand at tail and preserves legacy agent fallback when sshKeyPath omitted", () => {
  const withKey = buildHardenedSshArgs({
    host: "192.168.122.10",
    sshUser: "tester",
    sshKeyPath: "/home/user/.ssh/id_ed25519",
    knownHostsFile: "/home/user/.ssh/known_hosts",
    remoteCommand: "exec /bin/sh -c 'true'",
  });
  assertEquals(withKey.slice(-5), [
    "-l",
    "tester",
    "--",
    "192.168.122.10",
    "exec /bin/sh -c 'true'",
  ]);
  assert(pairPresent(withKey, "-o", "IdentityAgent=none"));
  assert(pairPresent(withKey, "-o", "IdentitiesOnly=yes"));

  const envWithKey = buildSshEnv({
    sshKeyPath: "/home/user/.ssh/id_ed25519",
    baseEnv: {
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
      SSH_AUTH_SOCK: "/run/user/1000/agent.sock",
    },
  });
  assertEquals(envWithKey.SSH_AUTH_SOCK, undefined);
  assertEquals(envWithKey.PATH, "/usr/bin:/bin");

  // Backward-compatible legacy Slice 1 fallback when sshKeyPath is omitted.
  const withoutKey = buildHardenedSshArgs({
    host: "192.168.122.10",
    sshUser: "tester",
    remoteCommand: "true",
  });
  assert(!withoutKey.includes("IdentityAgent=none"));
  assert(!withoutKey.includes("IdentitiesOnly=yes"));
  assert(pairPresent(withoutKey, "-o", "StrictHostKeyChecking=accept-new"));

  const envWithoutKey = buildSshEnv({
    baseEnv: {
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
      SSH_AUTH_SOCK: "/run/user/1000/agent.sock",
    },
  });
  assertEquals(envWithoutKey.SSH_AUTH_SOCK, "/run/user/1000/agent.sock");
});

Deno.test("validators reject @ in host, whitespace, control chars, invalid env keys, /tmp workspace, and subdir escape", () => {
  assertEquals(validateSshHost("192.168.122.10"), "192.168.122.10");
  assertEquals(validateSshHost("build.lan.home"), "build.lan.home");
  for (
    const badHost of [
      "",
      "root@192.168.122.10",
      "user@evil.example",
      "host name",
      "host\tname",
      "host\nname",
      "host\x00name",
      "-oProxyCommand=evil",
    ]
  ) {
    assertThrows(() => validateSshHost(badHost), Error, undefined, badHost);
    assertThrows(() =>
      buildHardenedSshArgs({
        host: badHost,
        sshUser: "tester",
        remoteCommand: "true",
      })
    );
  }

  assertEquals(validateSshUser("tester"), "tester");
  assertThrows(() => validateSshUser("root@evil"));
  assertThrows(() => validateSshUser("-bad"));
  assertThrows(() => validateSshUser("bad user"));

  assertEquals(validateSshEnvKey("FOO_BAR_1"), "FOO_BAR_1");
  assertThrows(() => validateSshEnvKey("1BAD"));
  assertThrows(() => validateSshEnvKey("BAD-KEY"));
  assertThrows(() => validateSshEnvKey("A=B"));

  assertEquals(shellQuote("it's safe"), "'it'\\''s safe'");
  assertEquals(
    resolveGuestSubdir("/home/tester/work", "sub/dir"),
    "/home/tester/work/sub/dir",
  );
  assertThrows(() => resolveGuestSubdir("/tmp/work"));
  assertThrows(() => resolveGuestSubdir("/home/tester/work", "../escape"));
  assertThrows(() => resolveGuestSubdir("/home/tester/work", "/etc"));
  assertThrows(() => resolveGuestSubdir("/home/tester/work", "bad\x00path"));
});

Deno.test("buildRemoteExecCommand uses portable base64 POSIX wrapper, Linux/macOS base64 flags, and 128 KiB cap", () => {
  const linux = buildRemoteExecCommand(
    "/home/tester/work",
    {
      argv: ["pytest", "-k", "a b"],
      cwd: "/home/tester/work/repo",
      env: { FOO: "bar baz" },
    },
    { platform: "linux" },
  );
  assert(
    linux.command.startsWith("exec /bin/sh -c 'eval \"$(printf %s ") &&
      linux.command.endsWith(" | base64 -d)\"'"),
  );
  const decoded = decodeRemotePosixScript(linux.command)!;
  assert(decoded.includes("set -m"));
  assert(decoded.includes("TMPDIR="));
  assert(decoded.includes("/home/tester/work/tmp"));
  assert(decoded.includes("export FOO='bar baz'"));
  assert(decoded.includes("cd -- '/home/tester/work/repo'"));
  assert(decoded.includes("OTK-EXIT:"));
  assert(decoded.includes(linux.nonce));

  const macos = buildRemoteExecCommand(
    "/Users/tester/work",
    { argv: ["uname", "-a"] },
    { platform: "macos" },
  );
  assert(macos.command.endsWith(" | base64 -D)\"'"));

  // Enforce < 128 KiB cap on both raw payload and base64-wrapped command.
  const hugeArg = "x".repeat(SSH_MAX_COMMAND_BYTES);
  assertThrows(() =>
    buildRemoteExecCommand("/home/tester/work", { argv: ["echo", hugeArg] })
  );
  const bigScript = "a".repeat(100 * 1024); // > 128 KiB once base64 encoded
  assertThrows(() => encodeRemotePosixScript(bigScript));
});

Deno.test("KnownHostsStore serializes first-connect pinning atomically and supports forget()", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "otk-kh-test-" });
  try {
    const store = new KnownHostsStore(stateDir);
    assertThrows(() => validateKnownHostsKey("../escape"));
    assertThrows(() => validateKnownHostsKey("a/b"));
    assertThrows(() => validateKnownHostsKey(""));

    assertEquals(await store.hasPinned("vm-alpha"), false);

    // Launch two concurrent acquires on an unpinned target.
    const order: string[] = [];
    const firstPromise = store.acquire("vm-alpha");
    const firstLease = await firstPromise;
    order.push("first-acquired");
    assertEquals(firstLease.hostKeyPolicy, "accept-new");
    assert(firstLease.knownHostsFile !== store.pathFor("vm-alpha"));

    // Second acquire must wait until first commits/releases!
    let secondResolved = false;
    const secondPromise = store.acquire("vm-alpha").then((lease) => {
      secondResolved = true;
      order.push("second-acquired");
      return lease;
    });
    await new Promise((r) => setTimeout(r, 25));
    assertEquals(secondResolved, false);

    // Simulate OpenSSH writing the discovered host key during handshake.
    await Deno.writeTextFile(
      firstLease.knownHostsFile!,
      "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey\n",
    );
    await firstLease.commit();
    firstLease.release();

    const secondLease = await secondPromise;
    assertEquals(order, ["first-acquired", "second-acquired"]);
    assertEquals(secondLease.hostKeyPolicy, "strict");
    assertEquals(secondLease.knownHostsFile, store.pathFor("vm-alpha"));
    secondLease.release();

    assertEquals(await store.hasPinned("vm-alpha"), true);
    const saved = await Deno.readTextFile(store.pathFor("vm-alpha"));
    assert(saved.includes("ssh-ed25519"));

    // Failed first-connect (empty temp file) must NOT leave a pinned file or temp debris.
    const failLease = await store.acquire("vm-fail");
    assertEquals(failLease.hostKeyPolicy, "accept-new");
    await failLease.commit();
    failLease.release();
    assertEquals(await store.hasPinned("vm-fail"), false);

    // forget() removes pinned file cleanly and returns false on repeat.
    assertEquals(await store.forget("vm-alpha"), true);
    assertEquals(await store.hasPinned("vm-alpha"), false);
    assertEquals(await store.forget("vm-alpha"), false);

    // Explicit pin() writes atomically.
    const pinnedPath = await store.pin(
      "vm-cloud",
      "10.0.0.5 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICloudKey\n",
    );
    assertEquals(pinnedPath, join(stateDir, "known-hosts", "vm-cloud"));
    assertEquals(await store.hasPinned("vm-cloud"), true);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("StderrTrailerFilter strips OTK-EXIT across arbitrary 1-byte splits and rejects forged child trailers", () => {
  const nonce = createJobNonce();
  const wrongNonce = createJobNonce();

  // Direct parser check.
  assertEquals(parseExitTrailer(`err\n\nOTK-EXIT:${nonce}:255:\n`, nonce), {
    before: "err\n",
    trailer: { found: true, code: 255 },
  });
  assertEquals(
    parseExitTrailer(`\nOTK-EXIT:${nonce}:137:SIGKILL\n`, nonce),
    {
      before: "",
      trailer: { found: true, code: 137, signal: "SIGKILL" },
    },
  );
  assertEquals(
    parseExitTrailer(`forged\nOTK-EXIT:${wrongNonce}:0:\n`, nonce).trailer,
    { found: false },
  );

  // Feed 1 byte at a time with a forged child trailer followed by the real trailer!
  const filter = new StderrTrailerFilter(nonce);
  const forgedLine = `real-err\nOTK-EXIT:${wrongNonce}:0:\nmore-err`;
  const wire = enc.encode(`${forgedLine}\nOTK-EXIT:${nonce}:42:\n`);
  const emitted: Uint8Array[] = [];
  for (let i = 0; i < wire.byteLength; i++) {
    const out = filter.push(wire.subarray(i, i + 1));
    if (out) emitted.push(out);
  }
  const flushed = filter.flush();
  if (flushed.remainder) emitted.push(flushed.remainder);

  const joined = emitted.map((c) => dec.decode(c)).join("");
  assertEquals(joined, forgedLine);
  assert(!joined.includes(nonce));
  assertEquals(flushed.trailer, { found: true, code: 42 });

  // Missing trailer preserves all stderr bytes and reports found=false.
  const noTrailerFilter = new StderrTrailerFilter(nonce);
  const rawErr = enc.encode(
    "ssh: connect to host 10.0.0.9: Connection refused\n",
  );
  const p1 = noTrailerFilter.push(rawErr);
  const f1 = noTrailerFilter.flush();
  const all = (p1 ? dec.decode(p1) : "") +
    (f1.remainder ? dec.decode(f1.remainder) : "");
  assertEquals(all, "ssh: connect to host 10.0.0.9: Connection refused\n");
  assertEquals(f1.trailer, { found: false });
});

Deno.test("BoundedAsyncQueue enforces item/byte backpressure and unblocks producers on close", async () => {
  const queue = new BoundedAsyncQueue<string>({ maxItems: 2, maxBytes: 100 });
  assertEquals(await queue.push("a", 40), true);
  assertEquals(await queue.push("b", 40), true);

  let thirdPushed = false;
  const p3 = queue.push("c", 40).then((ok) => {
    thirdPushed = ok;
    return ok;
  });
  await new Promise((r) => setTimeout(r, 15));
  assertEquals(thirdPushed, false);
  assertEquals(queue.size, 2);

  assertEquals(await queue.shift(), { value: "a", done: false });
  assertEquals(await p3, true);
  assertEquals(await queue.shift(), { value: "b", done: false });
  assertEquals(await queue.shift(), { value: "c", done: false });

  queue.close();
  assertEquals(await queue.push("d", 10), false);
  assertEquals(await queue.shift(), { value: undefined, done: true });
});

Deno.test("sshExec separates exit 255 from SSH transport failure and enforces stream backpressure", async () => {
  const conn = {
    host: "192.168.122.10",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/id_ed25519",
  };

  // 1. Real remote exit 255 (trailer present) -> { t: "exit", code: 255 }.
  const exit255Events = [];
  for await (
    const ev of sshExec(
      (args): SshProcess => {
        const nonce = extractNonce(args.at(-1)!);
        return {
          stdin: new WritableStream(),
          stdout: new ReadableStream({ start: (c) => c.close() }),
          stderr: new ReadableStream({
            start(c) {
              c.enqueue(
                enc.encode(`app exited 255\n\nOTK-EXIT:${nonce}:255:\n`),
              );
              c.close();
            },
          }),
          status: Promise.resolve({ code: 255 }),
          kill() {},
        };
      },
      conn,
      { argv: ["sh", "-c", "exit 255"] },
    )
  ) {
    exit255Events.push(ev);
  }
  assertEquals(exit255Events.at(-1), { t: "exit", code: 255 });
  const errText = exit255Events
    .filter((e) => e.t === "stderr")
    .map((e) => dec.decode(decodeBase64(e.d)))
    .join("");
  assertEquals(errText, "app exited 255\n");

  // 2. SSH transport failure (exit 255, NO trailer) -> { t: "error", message }.
  const transportEvents = [];
  for await (
    const ev of sshExec(
      (): SshProcess => ({
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start: (c) => c.close() }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode("Permission denied (publickey).\n"));
            c.close();
          },
        }),
        status: Promise.resolve({ code: 255 }),
        kill() {},
      }),
      conn,
      { argv: ["true"] },
    )
  ) {
    transportEvents.push(ev);
  }
  const lastErr = transportEvents.at(-1);
  assert(lastErr?.t === "error", "expected error event on missing trailer");
  assert(lastErr.message.includes("SSH transport failed"));
  assert(lastErr.message.includes("Permission denied"));

  // 3. Backpressure: noisy stdout stream pauses pulls while consumer waits.
  let pulledCount = 0;
  const totalChunks = 30;
  const iter = sshExec(
    (args): SshProcess => {
      const nonce = extractNonce(args.at(-1)!);
      const stdout = new ReadableStream<Uint8Array>({
        pull(c) {
          if (pulledCount >= totalChunks) {
            c.close();
            return;
          }
          pulledCount++;
          c.enqueue(new Uint8Array(1024));
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`\nOTK-EXIT:${nonce}:0:\n`));
          c.close();
        },
      });
      return {
        stdin: new WritableStream(),
        stdout,
        stderr,
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    },
    conn,
    { argv: ["yes"] },
    { maxQueuedChunks: 2, maxQueuedBytes: 4096 },
  )[Symbol.asyncIterator]();

  const first = await iter.next();
  assert(!first.done && first.value.t === "stdout");
  await new Promise((r) => setTimeout(r, 25));
  // With maxQueuedChunks=2, the reader must be paused well below totalChunks=30!
  assert(
    pulledCount < 10,
    `expected backpressure to cap pulls below 10, got ${pulledCount}`,
  );
  // Drain remaining events cleanly.
  while (!(await iter.next()).done) {
    // drain
  }
  assertEquals(pulledCount, totalChunks);
});

Deno.test("sshSync builds staged atomic script, enforces maxBytes cap, and cleans up on failure", async () => {
  const script = buildRemoteSyncScript(
    "/home/tester/work",
    "/home/tester/work/repo",
    "deadbeef12345678",
  );
  assert(script.includes("/home/tester/work/.otk-sync-deadbeef12345678"));
  assert(script.includes("tar -x --no-same-owner --no-same-permissions"));
  assert(script.includes("trap otk_cleanup EXIT INT TERM HUP"));

  const conn = {
    host: "192.168.122.10",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/id_ed25519",
  };

  let writtenBytes = 0;
  let killed = false;
  await assertRejects(
    () =>
      sshSync(
        (): SshProcess => ({
          stdin: new WritableStream({
            write(chunk) {
              writtenBytes += chunk.byteLength;
            },
          }),
          stdout: new ReadableStream({ start: (c) => c.close() }),
          stderr: new ReadableStream({ start: (c) => c.close() }),
          status: Promise.resolve({ code: 1 }),
          kill() {
            killed = true;
          },
        }),
        conn,
        {
          subdir: "repo",
          maxBytes: 100,
          stream: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(60));
              c.enqueue(new Uint8Array(60));
              c.close();
            },
          }),
        },
      ),
    Error,
    "exceeded 100 bytes",
  );
  assertEquals(writtenBytes, 60);
  assertEquals(killed, true);
});

Deno.test("sshPull streams framed data chunks with SHA-256 and surfaces remote errors", async () => {
  const conn = {
    host: "192.168.122.10",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/id_ed25519",
  };
  const part1 = enc.encode("hello-");
  const part2 = enc.encode("world!\n");
  const combined = enc.encode("hello-world!\n");

  const events = [];
  for await (
    const ev of sshPull(
      (): SshProcess => ({
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(part1);
            c.enqueue(part2);
            c.close();
          },
        }),
        stderr: new ReadableStream({ start: (c) => c.close() }),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      }),
      conn,
      { path: "/home/tester/work/file.txt" },
    )
  ) {
    events.push(ev);
  }
  const end = events.at(-1);
  assertEquals(end, {
    t: "end",
    sha256: createHash("sha256").update(combined).digest("hex"),
    size: combined.byteLength,
  });

  const errEvents = [];
  for await (
    const ev of sshPull(
      (): SshProcess => ({
        stdout: new ReadableStream({ start: (c) => c.close() }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode("cat: missing: No such file or directory\n"));
            c.close();
          },
        }),
        status: Promise.resolve({ code: 1 }),
        kill() {},
      }),
      conn,
      { path: "/home/tester/work/missing" },
    )
  ) {
    errEvents.push(ev);
  }
  assertEquals(errEvents, [{
    t: "error",
    message: "cat: missing: No such file or directory",
  }]);
});

Deno.test("readBoundedStderr caps unbounded child stderr to trailing maxBytes", async () => {
  const bigStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode("A".repeat(4096)));
      controller.enqueue(enc.encode("B".repeat(100)));
      controller.enqueue(enc.encode("TAIL-ERROR"));
      controller.close();
    },
  });
  const text = await readBoundedStderr(bigStream, 32);
  assertEquals(text.length, 32);
  assert(text.endsWith("TAIL-ERROR"));
  assertEquals(text, "B".repeat(22) + "TAIL-ERROR");
});

Deno.test("terminateSyncProcess sends SIGTERM and escalates to SIGKILL when child ignores SIGTERM", async () => {
  // 1. Exits cleanly on SIGTERM without escalating to SIGKILL.
  const cleanSignals: (Deno.Signal | undefined)[] = [];
  const cleanStatus = Promise.withResolvers<{ code: number }>();
  const cleanProc: SshProcess = {
    stdout: new ReadableStream({ start: (c) => c.close() }),
    stderr: new ReadableStream({ start: (c) => c.close() }),
    status: cleanStatus.promise,
    kill(sig) {
      cleanSignals.push(sig);
      if (sig === "SIGTERM") cleanStatus.resolve({ code: 143 });
    },
  };
  await terminateSyncProcess(cleanProc, 5_000);
  assertEquals(cleanSignals, ["SIGTERM"]);

  // 2. Ignores SIGTERM -> escalates to SIGKILL after grace period.
  const stuckSignals: (Deno.Signal | undefined)[] = [];
  const stuckStatus = Promise.withResolvers<{ code: number }>();
  const stuckProc: SshProcess = {
    stdout: new ReadableStream({ start: (c) => c.close() }),
    stderr: new ReadableStream({ start: (c) => c.close() }),
    status: stuckStatus.promise,
    kill(sig) {
      stuckSignals.push(sig);
      if (sig === "SIGKILL") stuckStatus.resolve({ code: 137 });
    },
  };
  await terminateSyncProcess(stuckProc, 15);
  assertEquals(stuckSignals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("sshSync escalates to SIGKILL on upstream stream abort error and bounds stderr", async () => {
  const conn = {
    host: "192.168.122.10",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/id_ed25519",
  };
  const signals: (Deno.Signal | undefined)[] = [];
  const status = Promise.withResolvers<{ code: number }>();
  let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;

  const failingStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("payload_too_large"));
    },
  });

  await assertRejects(
    () =>
      sshSync(
        (): SshProcess => ({
          stdin: new WritableStream(),
          stdout: new ReadableStream({ start: (c) => c.close() }),
          stderr: new ReadableStream({
            start(c) {
              stderrCtrl = c;
            },
          }),
          status: status.promise,
          kill(sig) {
            signals.push(sig);
            if (sig === "SIGKILL") {
              stderrCtrl.close();
              status.resolve({ code: 137 });
            }
          },
        }),
        conn,
        { stream: failingStream, maxBytes: 1024 },
        { abortGraceMs: 15 },
      ),
    Error,
    "payload_too_large",
  );
  assertEquals(signals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("Windows workspace path validation, subdir containment, HostKeyAlias, and PowerShell UTF-16LE encoding", () => {
  assertEquals(
    validateWorkspacePath("C:\\Users\\tester\\work\\", "windows"),
    "C:/Users/tester/work",
  );
  assertEquals(validateWorkspacePath("D:\\", "windows"), "D:/");
  assertThrows(() => validateWorkspacePath("/home/tester/work", "windows"));
  assertThrows(() => validateWorkspacePath("/tmp/work", "windows"));
  assertThrows(() =>
    validateWorkspacePath("C:/Users/tester/../Admin", "windows")
  );
  assertThrows(() => validateWorkspacePath("\\\\server\\share", "windows"));
  // POSIX validation stays strict.
  assertThrows(() => validateWorkspacePath("/tmp/work", "linux"));
  assertThrows(() => validateWorkspacePath("C:/Users/tester/work", "linux"));

  assertEquals(
    resolveGuestSubdir("C:\\Users\\tester\\work", "sub\\dir", "windows"),
    "C:/Users/tester/work/sub/dir",
  );
  assertEquals(
    resolveGuestSubdir("C:/Users/tester/work", "a/b/../c", "windows"),
    "C:/Users/tester/work/a/c",
  );
  assertThrows(() =>
    resolveGuestSubdir("C:/Users/tester/work", "../escape", "windows")
  );
  assertThrows(() =>
    resolveGuestSubdir("C:/Users/tester/work", "D:/other", "windows")
  );
  assertThrows(() =>
    resolveGuestSubdir("C:/Users/tester/work", "\\absolute", "windows")
  );

  // HostKeyAlias support and validation.
  const args = buildHardenedSshArgs({
    host: "10.4.10.165",
    sshUser: "tester",
    knownHostsFile: "/home/user/.ssh/known_hosts",
    hostKeyAlias: "windows-test-815",
    remoteCommand: "cmd.exe /c exit 0",
  });
  assert(args.includes("HostKeyAlias=windows-test-815"));
  assertThrows(() =>
    buildHardenedSshArgs({
      host: "10.4.10.165",
      sshUser: "tester",
      hostKeyAlias: "-oProxyCommand=evil",
      remoteCommand: "cmd.exe /c exit 0",
    })
  );

  // psQuote + UTF-16LE roundtrip + Windows OpenSSH cmd.exe 8,000-char ceiling.
  assertEquals(WINDOWS_SSH_MAX_COMMAND_CHARS, 8_000);
  assertEquals(
    psQuote("it's \u2019quoted\u2019"),
    "'it''s \u2019\u2019quoted\u2019\u2019'",
  );
  const encoded = encodeRemotePowerShellScript("Write-Output 'hello'");
  assert(
    encoded.startsWith(
      "powershell.exe -NoProfile -NonInteractive -EncodedCommand ",
    ),
  );
  assertEquals(decodeRemotePowerShellScript(encoded), "Write-Output 'hello'");
  assertThrows(
    () => encodeRemotePowerShellScript("x".repeat(3_500)),
    Error,
    "8000",
  );

  // quoteWindowsCommandLineArg preserves empty args, JSON quotes, spaces, and backslashes per CommandLineToArgvW.
  assertEquals(quoteWindowsCommandLineArg(""), '""');
  assertEquals(quoteWindowsCommandLineArg("plain"), "plain");
  assertEquals(quoteWindowsCommandLineArg('{"a":"b"}'), '"{\\"a\\":\\"b\\"}"');
  assertEquals(quoteWindowsCommandLineArg("C:\\a b\\"), '"C:\\a b\\\\"');
  assertEquals(quoteWindowsCommandLineArg('a\\"b'), '"a\\\\\\"b"');
  assertEquals(
    quoteWindowsCommandLineArg("C:\\Program Files\\App\\"),
    '"C:\\Program Files\\App\\\\"',
  );

  // quoteWindowsBatchArg / formatWindowsBatchArgs mitigate CVE-2024-24576 (BatBadBut) for .cmd/.bat targets.
  assertEquals(quoteWindowsBatchArg(""), '""');
  assertEquals(quoteWindowsBatchArg("plain"), "plain");
  assertEquals(quoteWindowsBatchArg("a&ver"), '"a&ver"');
  assertEquals(
    quoteWindowsBatchArg("https://host/x?a=1&b=2"),
    '"https://host/x?a=1&b=2"',
  );
  assertEquals(quoteWindowsBatchArg("a|b<c>d^e"), '"a|b<c>d^e"');
  assertThrows(() => quoteWindowsBatchArg('a"&ver'));
  assertThrows(() => quoteWindowsBatchArg("%PATH%"));
  assertThrows(() => quoteWindowsBatchArg("line1\nline2"));
  assertThrows(() => quoteWindowsBatchArg("line1\rline2"));
  assertEquals(
    formatWindowsBatchArgs(["a&ver", "https://host/x?a=1&b=2"]),
    { ok: true, line: '"a&ver" "https://host/x?a=1&b=2"' },
  );
  const unsafeBatch = formatWindowsBatchArgs(["ok", 'a"&ver']);
  assertEquals(unsafeBatch.ok, false);
});

Deno.test("sshExec, sshSync, and sshPull support platform: 'windows' with PowerShell UTF-16LE and HostKeyAlias", async () => {
  const conn = {
    host: "10.4.10.165",
    sshUser: "tester",
    workspace: "C:/Users/tester/work",
    sshKeyPath: "/home/user/.ssh/id_vm-agent",
    knownHosts: "/home/user/.ssh/known_hosts",
    hostKeyAlias: "windows-test-815",
    platform: "windows" as const,
  };

  // Direct script builders sanity checks: single-copy argv, runtime .exe/.cmd quoting, and cmdlet $? handling.
  const uniqueArg = "UNIQUE_PAYLOAD_MARKER_98765";
  const execScript = buildRemoteWindowsExecScript(
    conn.workspace,
    {
      argv: ["cargo", "test", uniqueArg, "", '{"a":"b"}', "C:\\a b\\"],
      cwd: "C:/Users/tester/work/airgraph",
      env: { RUST_LOG: "info" },
    },
    "0123456789abcdef",
  );
  assert(execScript.includes("$env:TMP=$t"));
  assert(execScript.includes("$env:TEMP=$t"));
  assert(execScript.includes("$env:TMPDIR=$t"));
  assert(execScript.includes("$env:RUST_LOG = 'info'"));
  assert(
    execScript.includes(
      "Set-Location -LiteralPath 'C:/Users/tester/work/airgraph'",
    ),
  );
  // argv must be embedded strictly ONCE (no 3x duplication across cmdlet/.exe/.cmd branches).
  assertEquals(execScript.split(uniqueArg).length - 1, 1);
  assert(execScript.includes("$ci.CommandType -eq 'Application'"));
  assert(execScript.includes("$ci.Source -match '\\.(cmd|bat)$'"));
  assert(execScript.includes("function otk_qexe([string]$x)"));
  assert(execScript.includes("function otk_qbat([string]$x)"));
  assert(execScript.includes("$otk_rc=126"));
  assert(!execScript.includes("RedirectStandardOutput"));
  assert(!execScript.includes("RedirectStandardError"));
  assert(execScript.includes("OTK-EXIT:${otk_nonce}:${e}:"));

  // Direct buildRemoteExecCommand(..., { platform: "windows" }) comfortably fits 400-char and 1,200-char args under 8,000 chars.
  const arg400 = "a".repeat(400);
  const direct400 = buildRemoteExecCommand(
    conn.workspace,
    { argv: ["node", "-e", arg400] },
    { platform: "windows", nonce: "0123456789abcdef" },
  );
  assert(direct400.command.length <= WINDOWS_SSH_MAX_COMMAND_CHARS);
  const decoded400 = decodeRemotePowerShellScript(direct400.command) ?? "";
  assertEquals(decoded400.split(arg400).length - 1, 1);

  const arg1200 = "b".repeat(1200);
  const direct1200 = buildRemoteExecCommand(
    conn.workspace,
    { argv: ["node", "-e", arg1200] },
    { platform: "windows", nonce: "0123456789abcdef" },
  );
  assert(direct1200.command.length <= WINDOWS_SSH_MAX_COMMAND_CHARS);
  const decoded1200 = decodeRemotePowerShellScript(direct1200.command) ?? "";
  assertEquals(decoded1200.split(arg1200).length - 1, 1);

  // Oversized direct -EncodedCommand still fails cleanly at validation time.
  assertThrows(
    () =>
      buildRemoteExecCommand(
        conn.workspace,
        { argv: ["node", "-e", "z".repeat(4_000)] },
        { platform: "windows", nonce: "0123456789abcdef" },
      ),
    Error,
    "8000",
  );

  // Constant-size Windows stdin bootstrap stays well under 2,000 chars.
  const bootstrap = buildRemoteWindowsStdinBootstrapCommand();
  assert(bootstrap.length < 2_000);
  const decodedBootstrap = decodeRemotePowerShellScript(bootstrap) ?? "";
  assert(decodedBootstrap.includes("[Console]::In.ReadLine()"));
  assert(decodedBootstrap.includes("[scriptblock]::Create($s)"));

  // Cmdlet failure path clears $global:LASTEXITCODE=$null and checks $? so Write-Error produces rc=1.
  const cmdletScript = buildRemoteWindowsExecScript(
    conn.workspace,
    { argv: ["Write-Error", "failed"] },
    "0123456789abcdef",
  );
  assert(cmdletScript.includes("$global:LASTEXITCODE=$null"));
  assert(!cmdletScript.includes("$global:LASTEXITCODE=0"));
  assert(cmdletScript.includes("$otk_ok=$?"));
  assert(cmdletScript.includes("if(!$otk_ok)"));

  const syncScript = buildRemoteWindowsSyncScript(
    conn.workspace,
    "C:/Users/tester/work/repo",
    "deadbeef12345678",
  );
  assert(syncScript.includes("$psi.FileName = 'tar.exe'"));
  assert(syncScript.includes("[Console]::OpenStandardInput()"));
  assert(syncScript.includes("$p.StandardInput.BaseStream"));

  const pullCmd = buildRemotePullCommand(
    "C:/Users/tester/work/out.bin",
    "windows",
  );
  const decodedPull = decodeRemotePowerShellScript(pullCmd);
  assert(decodedPull?.includes("[System.IO.File]::OpenRead($otk_path)"));
  assert(decodedPull?.includes("[Console]::OpenStandardOutput()"));

  // End-to-end sshExec (stdin bootstrap, including 20,000-char payload), sshSync, sshPull over fake SshSpawner.
  const seenArgs: string[][] = [];
  const capturedExecScripts: string[] = [];
  let capturedSyncBytes = new Uint8Array();
  const pullBytes = new Uint8Array([0x00, 0x4d, 0x5a, 0xff, 0x10, 0x20]);

  const spawner = (args: readonly string[]): SshProcess => {
    seenArgs.push([...args]);
    const cmd = args.at(-1) ?? "";
    const decoded = decodeRemotePowerShellScript(cmd) ?? "";

    if (decoded.includes("[Console]::In.ReadLine()")) {
      const stdinChunks: Uint8Array[] = [];
      let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const status = Promise.withResolvers<{ code: number }>();
      return {
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            stdinChunks.push(new Uint8Array(chunk));
          },
          close() {
            const total = stdinChunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of stdinChunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            const b64Line = dec.decode(merged).trim();
            const script = dec.decode(decodeBase64(b64Line));
            capturedExecScripts.push(script);
            const m = /\$otk_nonce='([a-f0-9]+)'/.exec(script);
            assert(m, "expected nonce in Windows stdin-bootstrapped script");
            outCtrl.enqueue(enc.encode("win-ok\r\n"));
            outCtrl.close();
            errCtrl.enqueue(enc.encode(`warn\nOTK-EXIT:${m[1]}:0:\n`));
            errCtrl.close();
            status.resolve({ code: 0 });
          },
        }),
        stdout: new ReadableStream({
          start(c) {
            outCtrl = c;
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            errCtrl = c;
          },
        }),
        status: status.promise,
        kill() {},
      };
    }

    if (decoded.includes("tar.exe")) {
      const chunks: Uint8Array[] = [];
      return {
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(new Uint8Array(chunk));
          },
          close() {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            capturedSyncBytes = merged;
          },
        }),
        stdout: new ReadableStream({ start: (c) => c.close() }),
        stderr: new ReadableStream({ start: (c) => c.close() }),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    }

    if (decoded.includes("OpenRead")) {
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(pullBytes);
            c.close();
          },
        }),
        stderr: new ReadableStream({ start: (c) => c.close() }),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    }

    throw new Error(`Unexpected command: ${cmd}`);
  };

  // 1a. Normal Windows exec via constant-size stdin bootstrap
  const execEvents = [];
  for await (
    const ev of sshExec(spawner, conn, {
      argv: ["cmd.exe", "/c", "echo", "win-ok"],
    })
  ) {
    execEvents.push(ev);
  }
  assert(seenArgs[0].includes("HostKeyAlias=windows-test-815"));
  assert((seenArgs[0].at(-1) ?? "").length < 2_000);
  assertEquals(execEvents.at(-1), { t: "exit", code: 0 });
  const stderrOut = execEvents
    .filter((e) => e.t === "stderr")
    .map((e) => dec.decode(decodeBase64(e.d)))
    .join("");
  assertEquals(stderrOut, "warn");

  // 1b. 20,000-char argument succeeds cleanly over stdin bootstrap (command line stays < 2,000 chars)
  const hugeArg = "x".repeat(20_000);
  const hugeEvents = [];
  for await (
    const ev of sshExec(spawner, conn, {
      argv: ["node", "-e", hugeArg],
    })
  ) {
    hugeEvents.push(ev);
  }
  assert((seenArgs[1].at(-1) ?? "").length < 2_000);
  assertEquals(hugeEvents.at(-1), { t: "exit", code: 0 });
  assert(capturedExecScripts[1].includes(hugeArg));
  assertEquals(capturedExecScripts[1].split(hugeArg).length - 1, 1);

  // 2. Sync
  const tarPayload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]);
  const syncRes = await sshSync(spawner, conn, {
    subdir: "airgraph",
    stream: new ReadableStream({
      start(c) {
        c.enqueue(tarPayload);
        c.close();
      },
    }),
  });
  assertEquals(syncRes, {
    bytes: tarPayload.byteLength,
    destination: "C:/Users/tester/work/airgraph",
  });
  assertEquals(capturedSyncBytes, tarPayload);

  // 3. Pull
  const pullEvents = [];
  for await (
    const ev of sshPull(spawner, conn, {
      path: "C:/Users/tester/work/out.bin",
    })
  ) {
    pullEvents.push(ev);
  }
  const expectedHash = createHash("sha256").update(pullBytes).digest("hex");
  assertEquals(pullEvents.at(-1), {
    t: "end",
    sha256: expectedHash,
    size: pullBytes.byteLength,
  });
});
