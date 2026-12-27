// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import { join } from "@std/path";
import { TargetError, type TargetRecord } from "@otk/target-contract";
import { decodeRemotePosixScript, type SshSpawner } from "@otk/target-ssh-core";
import {
  createProxmoxLxcProvider,
  defaultResolveProxmoxSecret,
  formatOtkDescription,
  formatOtkTags,
  hasNestingEnabled,
  hasOtkInstallTag,
  mergeNestingFeature,
  mergeNet0Config,
  normalizeTlsFingerprint,
  parseGuestIpv4Output,
  parseOtkDescription,
  parsePctConfigOutput,
  parsePctListOutput,
  parsePctListSnapshotOutput,
  parseProxmoxSecretRef,
  type PctRunner,
  PROXMOX_LXC_DESCRIPTOR,
  publicProxmoxLxcConfig,
  validateProxmoxApiUrl,
  validateProxmoxLxcForkOverrides,
  validateProxmoxLxcPoolConfig,
  validateProxmoxLxcStaticConfig,
  verifyMergedFeatures,
} from "../mod.ts";

function bytesStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

function sshStaticTarget(
  overrides: Record<string, unknown> = {},
): TargetRecord {
  return {
    id: "pve-ct-201",
    label: "Agora LXC 201",
    provider: "proxmox-lxc",
    mode: "static",
    config: {
      node: "agora",
      ctid: 201,
      managementTransport: "ssh",
      guestTransport: "pct-exec",
      workspace: "/home/tester/work",
      managementHost: "agora.home",
      managementSshUser: "otk-lxc",
      managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      ...overrides,
    },
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: true, delete: true },
    },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

Deno.test("config validation: publicConfig strips apiTokenRef and all credentials/unknown fields", () => {
  const projected = publicProxmoxLxcConfig({
    node: "agora",
    ctid: 201,
    managementTransport: "api",
    guestTransport: "ssh",
    workspace: "/home/tester/work",
    apiUrl: "https://agora.home:8006",
    apiTokenRef: "env:PROXMOX_API_TOKEN",
    tlsFingerprint: "a".repeat(64),
    guestSshUser: "tester",
    guestSshKeyPath: "/home/user/.ssh/guest_ed25519",
    rawToken: "root@pam!otk=super-secret-value",
    password: "do-not-leak",
    unknownExtra: "strip-me",
  });

  assertEquals(projected.node, "agora");
  assertEquals(projected.apiUrl, "https://agora.home:8006");
  assertEquals(projected.tlsFingerprint, "a".repeat(64));
  assertEquals("apiTokenRef" in projected, false);
  assertEquals("rawToken" in projected, false);
  assertEquals("password" in projected, false);
  assertEquals("unknownExtra" in projected, false);
});

Deno.test("config validation: managementTransport 'api' rejects guestTransport 'pct-exec' in both static and pool modes", async () => {
  const provider = createProxmoxLxcProvider();
  const baseApi = {
    node: "agora",
    managementTransport: "api",
    guestTransport: "pct-exec",
    workspace: "/home/tester/work",
    apiUrl: "https://agora.home:8006",
    apiTokenRef: "env:PROXMOX_API_TOKEN",
  };

  const staticErr = await assertRejects(
    () =>
      provider.validateConfig(
        { ...baseApi, ctid: 201 },
        { mode: "static" },
      ),
    TargetError,
  );
  assertEquals(staticErr.code, "invalid_transport_combination");

  const poolErr = await assertRejects(
    () =>
      provider.validateConfig(
        { ...baseApi, templateCtid: 900, ctidMin: 9000, ctidMax: 9099 },
        { mode: "pool" },
      ),
    TargetError,
  );
  assertEquals(poolErr.code, "invalid_transport_combination");
});

Deno.test("config validation: apiTokenRef accepts only allowlisted secret refs, never raw tokens, and carries forward on edit", async () => {
  const provider = createProxmoxLxcProvider();

  // Raw token pasted directly must be rejected without echoing the token.
  const rawToken = "root@pam!otk=11111111-2222-3333-4444-555555555555";
  const err = await assertRejects(
    () =>
      provider.validateConfig(
        {
          node: "agora",
          ctid: 201,
          managementTransport: "api",
          guestTransport: "ssh",
          workspace: "/home/tester/work",
          apiUrl: "https://agora.home:8006",
          apiTokenRef: rawToken,
          guestSshUser: "tester",
          guestSshKeyPath: "/home/user/.ssh/guest_ed25519",
        },
        { mode: "static" },
      ),
    TargetError,
  );
  assertEquals(err.code, "invalid_secret_ref");
  assert(!err.message.includes(rawToken));
  assert(!err.safeMessage.includes(rawToken));

  // Unallowlisted env var must be rejected.
  assertThrows(() => parseProxmoxSecretRef("env:HOME"), TargetError);
  assertThrows(() => parseProxmoxSecretRef("file:../etc/passwd"), TargetError);

  // Valid API config normalizes apiUrl + tlsFingerprint and hides apiTokenRef from publicConfig.
  const validated = await provider.validateConfig(
    {
      node: "agora",
      ctid: 201,
      managementTransport: "api",
      guestTransport: "ssh",
      workspace: "/home/tester/work",
      apiUrl: "https://agora.home:8006/",
      apiTokenRef: "file:agora-pve.token",
      tlsFingerprint: "SHA256:" + "AB:".repeat(31) + "CD",
      guestSshUser: "tester",
      guestSshKeyPath: "/home/user/.ssh/guest_ed25519",
    },
    { mode: "static" },
  );
  assertEquals(validated.apiUrl, "https://agora.home:8006");
  assertEquals(validated.apiTokenRef, "file:agora-pve.token");
  assertEquals(validated.tlsFingerprint, "ab".repeat(31) + "cd");
  assertEquals("apiTokenRef" in provider.publicConfig(validated), false);

  // Updating without re-submitting apiTokenRef carries forward existing ref.
  const edited = await provider.validateConfig(
    {
      ...provider.publicConfig(validated),
      workspace: "/home/tester/work2",
    },
    { mode: "static", existing: validated },
  );
  assertEquals(edited.apiTokenRef, "file:agora-pve.token");
  assertEquals(edited.workspace, "/home/tester/work2");

  // Rejects plaintext http:// and embedded credentials in apiUrl.
  assertThrows(
    () => validateProxmoxApiUrl("http://agora.home:8006"),
    TargetError,
  );
  assertThrows(
    () => validateProxmoxApiUrl("https://root:pass@agora.home:8006"),
    TargetError,
  );
  assertThrows(() => normalizeTlsFingerprint("not-a-fingerprint"), TargetError);

  // Rejects /tmp workspace.
  assertThrows(
    () =>
      validateProxmoxLxcStaticConfig({
        node: "agora",
        ctid: 201,
        managementTransport: "ssh",
        guestTransport: "pct-exec",
        workspace: "/tmp/work",
        managementHost: "agora.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      }),
    TargetError,
  );

  // Descriptor declares static and pool modes.
  assertEquals([...PROXMOX_LXC_DESCRIPTOR.modes], ["static", "pool"]);
  assertEquals(
    validateProxmoxLxcPoolConfig({
      node: "agora",
      templateCtid: 900,
      ctidMin: 9000,
      ctidMax: 9050,
      cloneMode: "linked",
      managementTransport: "ssh",
      guestTransport: "pct-exec",
      workspace: "/home/tester/work",
      managementHost: "agora.home",
      managementSshUser: "otk-lxc",
      managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
    }).cloneMode,
    "linked",
  );
});

Deno.test("secret resolver: resolves env and verified 0600 file refs and rejects insecure files", async () => {
  const fromEnv = await defaultResolveProxmoxSecret("env:PROXMOX_API_TOKEN", {
    getEnv: (k) =>
      k === "PROXMOX_API_TOKEN" ? "root@pam!otk=tok-123\n" : undefined,
  });
  assertEquals(fromEnv, "root@pam!otk=tok-123");

  const tempDir = await Deno.makeTempDir({ prefix: "otk-pve-sec-" });
  try {
    const goodPath = join(tempDir, "agora.token");
    await Deno.writeTextFile(goodPath, "  root@pam!otk=file-secret-456 \n");
    await Deno.chmod(goodPath, 0o600);
    assertEquals(
      await defaultResolveProxmoxSecret("file:agora.token", {
        secretsDir: tempDir,
      }),
      "root@pam!otk=file-secret-456",
    );

    const loosePath = join(tempDir, "loose.token");
    await Deno.writeTextFile(loosePath, "root@pam!otk=secret-loose");
    await Deno.chmod(loosePath, 0o644);
    const looseErr = await assertRejects(
      () =>
        defaultResolveProxmoxSecret("file:loose.token", {
          secretsDir: tempDir,
        }),
      TargetError,
    );
    assertEquals(looseErr.code, "secret_insecure_permissions");
    assert(!looseErr.message.includes("secret-loose"));

    const symPath = join(tempDir, "sym.token");
    await Deno.symlink(goodPath, symPath);
    const symErr = await assertRejects(
      () =>
        defaultResolveProxmoxSecret("file:sym.token", {
          secretsDir: tempDir,
        }),
      TargetError,
    );
    assertEquals(symErr.code, "secret_insecure_path");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("helpers: feature merging, pct parsers, net0 merging, and OTK ownership markers", () => {
  assertEquals(mergeNestingFeature(undefined), "nesting=1");
  assertEquals(mergeNestingFeature(""), "nesting=1");
  assertEquals(
    mergeNestingFeature("keyctl=1,fuse=1"),
    "keyctl=1,fuse=1,nesting=1",
  );
  assertEquals(
    mergeNestingFeature("keyctl=1,nesting=0,fuse=1"),
    "keyctl=1,nesting=1,fuse=1",
  );
  assertEquals(mergeNestingFeature("nesting=1,keyctl=1"), "nesting=1,keyctl=1");
  assertEquals(hasNestingEnabled("keyctl=1,fuse=1,nesting=1"), true);
  assertEquals(hasNestingEnabled("keyctl=1,nesting=0"), false);
  assertEquals(
    verifyMergedFeatures("keyctl=1,fuse=1", "keyctl=1,fuse=1,nesting=1"),
    true,
  );
  assertEquals(
    verifyMergedFeatures("keyctl=1,fuse=1", "nesting=1"),
    false,
  );

  assertEquals(
    mergeNet0Config(
      "name=eth0,bridge=vmbr0,hwaddr=AA:BB:CC:DD:EE:FF,ip=dhcp,type=veth",
      "vmbr1",
      "10.10.0.50/24,gw=10.10.0.1",
    ),
    "name=eth0,bridge=vmbr1,hwaddr=AA:BB:CC:DD:EE:FF,ip=10.10.0.50/24,type=veth,gw=10.10.0.1",
  );

  assertEquals(formatOtkDescription("f-1234abcd"), "otk-managed=f-1234abcd");
  assertEquals(parseOtkDescription("otk-managed=f-1234abcd\n"), "f-1234abcd");
  assertEquals(parseOtkDescription("Template notes"), undefined);
  assertEquals(formatOtkTags("inst-abc"), "otk;otk-install-inst-abc");
  assertEquals(hasOtkInstallTag("otk;otk-install-inst-abc", "inst-abc"), true);
  assertEquals(hasOtkInstallTag("otk;otk-install-other", "inst-abc"), false);

  const list = parsePctListOutput(
    [
      "VMID       Status     Lock         Name",
      "101        running                 build-base",
      "9001       stopped                 otk-f-1234",
    ].join("\n"),
  );
  assertEquals(list, [
    { ctid: 101, status: "running", name: "build-base" },
    { ctid: 9001, status: "stopped", name: "otk-f-1234" },
  ]);

  const cfg = parsePctConfigOutput(
    9001,
    [
      "#otk-managed%3Df-1234abcd",
      "arch: amd64",
      "features: keyctl=1,fuse=1,nesting=1",
      "tags: otk;otk-install-inst-1",
      "unprivileged: 1",
    ].join("\n"),
  );
  assertEquals(cfg.unprivileged, true);
  assertEquals(cfg.features, "keyctl=1,fuse=1,nesting=1");
  assertEquals(cfg.description, "otk-managed=f-1234abcd");
  assertEquals(cfg.tags, "otk;otk-install-inst-1");

  const snaps = parsePctListSnapshotOutput(
    [
      "`-> clean-base          2026-12-16 08:00:00    initial snapshot",
      "  `-> pre-test          2026-12-16 09:30:00    before suite",
      "    `-> current         You are here!",
    ].join("\n"),
  );
  assertEquals(snaps.map((s) => s.name), ["clean-base", "pre-test"]);

  assertEquals(
    parseGuestIpv4Output(
      [
        "1: lo    inet 127.0.0.1/8 scope host lo",
        "2: eth0@if12    inet 192.168.50.42/24 brd 192.168.50.255 scope global eth0",
      ].join("\n"),
    ),
    "192.168.50.42",
  );
});

Deno.test("parsePctConfigOutput: decodes Proxmox VE 9 percent-encoded description lines and falls back on malformed escapes", () => {
  const singleLine = parsePctConfigOutput(
    9001,
    [
      "arch: amd64",
      "description: otk-managed=f-abc123%0A",
      "features: nesting=1",
      "tags: otk;otk-install-inst-1",
      "unprivileged: 1",
    ].join("\n"),
  );
  assertEquals(singleLine.description, "otk-managed=f-abc123\n");
  assertEquals(parseOtkDescription(singleLine.description), "f-abc123");

  const multiLine = parsePctConfigOutput(
    9002,
    [
      "arch: amd64",
      "description: line1%0Aotk-managed=f-abc123%0A",
      "unprivileged: 1",
    ].join("\n"),
  );
  assertEquals(multiLine.description, "line1\notk-managed=f-abc123\n");
  assertEquals(parseOtkDescription(multiLine.description), "f-abc123");

  const encodedEquals = parsePctConfigOutput(
    9003,
    [
      "arch: amd64",
      "description: otk-managed%3Df-abc123%0A",
      "unprivileged: 1",
    ].join("\n"),
  );
  assertEquals(encodedEquals.description, "otk-managed=f-abc123\n");
  assertEquals(parseOtkDescription(encodedEquals.description), "f-abc123");

  const malformed = parsePctConfigOutput(
    9004,
    [
      "arch: amd64",
      "description: bad%ZZescape",
      "unprivileged: 1",
    ].join("\n"),
  );
  assertEquals(malformed.description, "bad%ZZescape");
  assertEquals(parseOtkDescription(malformed.description), undefined);
});

Deno.test("pct-exec: binary-safe exec distinguishes real exit 255 from transport error, enforces TMPDIR, and cancels cleanly", async () => {
  const capturedCalls: Array<
    { args: readonly string[]; env: Readonly<Record<string, string>> }
  > = [];
  const binaryStdout = new Uint8Array([0x00, 0xff, 0x01, 0x41, 0x0a, 0xfe]);

  let mode: "exit255" | "transportFail" | "cancel" = "exit255";
  let killedSignal: string | undefined;
  let stdinClosed = false;

  const fakeSsh: SshSpawner = (args, options) => {
    capturedCalls.push({ args, env: options.env });
    const remoteCmd = args[args.length - 1];
    const hostScript = decodeRemotePosixScript(remoteCmd) ?? "";
    // Extract inner guest base64 payload from `pct exec <ctid> -- /bin/sh -c 'eval "$(printf %s <B64> | base64 -d)"'`.
    const b64Match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(
      hostScript,
    );
    assert(b64Match, `Expected base64 guest payload in: ${hostScript}`);
    const guestScript = new TextDecoder().decode(decodeBase64(b64Match[1]));
    const nonceMatch = /otk_nonce='([a-f0-9]+)'/.exec(guestScript);
    assert(nonceMatch, "Expected otk_nonce in guest script");
    assert(
      guestScript.includes("set -m"),
      "Expected POSIX set -m in guest script",
    );
    assert(
      guestScript.includes("otk_tmp='/home/tester/work/tmp'"),
      "Expected disk-backed TMPDIR in guest script",
    );
    const nonce = nonceMatch[1];

    if (mode === "exit255") {
      return {
        stdin: new WritableStream({
          close() {
            stdinClosed = true;
          },
        }),
        stdout: bytesStream([binaryStdout]),
        stderr: bytesStream([
          new TextEncoder().encode(`guest warning\nOTK-EXIT:${nonce}:255:\n`),
        ]),
        status: Promise.resolve({ code: 255 }),
        kill(sig) {
          killedSignal = sig;
        },
      };
    }

    if (mode === "transportFail") {
      return {
        stdin: new WritableStream(),
        stdout: bytesStream([]),
        stderr: bytesStream([
          new TextEncoder().encode(
            "ssh: connect to host agora.home: Connection refused\n",
          ),
        ]),
        status: Promise.resolve({ code: 255 }),
        kill(sig) {
          killedSignal = sig;
        },
      };
    }

    // Cancel scenario: wait until stdin closes, then emit SIGTERM exit trailer.
    let resolveStatus!: (v: { code: number; signal?: string | null }) => void;
    const status = new Promise<{ code: number; signal?: string | null }>(
      (r) => {
        resolveStatus = r;
      },
    );
    let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    return {
      stdin: new WritableStream({
        close() {
          stdinClosed = true;
          stderrCtrl.enqueue(
            new TextEncoder().encode(`\nOTK-EXIT:${nonce}:143:SIGTERM\n`),
          );
          stderrCtrl.close();
          stdoutCtrl.close();
          resolveStatus({ code: 143 });
        },
      }),
      stdout: new ReadableStream({
        start(c) {
          stdoutCtrl = c;
          c.enqueue(new TextEncoder().encode("started\n"));
        },
      }),
      stderr: new ReadableStream({
        start(c) {
          stderrCtrl = c;
        },
      }),
      status,
      kill(sig) {
        killedSignal = sig;
      },
    };
  };

  const provider = createProxmoxLxcProvider({ managementSsh: fakeSsh });
  const target = sshStaticTarget();

  // 1. Real exit 255 with binary stdout + valid trailer.
  mode = "exit255";
  const events1 = [];
  for await (const ev of provider.exec(target, { argv: ["run-bin"] })) {
    events1.push(ev);
  }
  assertEquals(events1.length, 3);
  assertEquals(events1[0].t, "stdout");
  if (events1[0].t === "stdout") {
    assertEquals(decodeBase64(events1[0].d), binaryStdout);
  }
  assertEquals(events1[1].t, "stderr");
  if (events1[1].t === "stderr") {
    assertEquals(
      new TextDecoder().decode(decodeBase64(events1[1].d)),
      "guest warning",
    );
  }
  assertEquals(events1[2], { t: "exit", code: 255 });

  // Verify hardened SSH argv & isolated env (no SSH_AUTH_SOCK with explicit key).
  assert(capturedCalls[0].args.includes("-F"));
  assert(capturedCalls[0].args.includes("/dev/null"));
  assert(capturedCalls[0].args.includes("IdentitiesOnly=yes"));
  assert(capturedCalls[0].args.includes("IdentityAgent=none"));
  assertEquals(capturedCalls[0].env.SSH_AUTH_SOCK, undefined);

  // 2. Transport failure (exit 255 without OTK-EXIT trailer) -> emits error, never exit!
  mode = "transportFail";
  const events2 = [];
  for await (const ev of provider.exec(target, { argv: ["echo", "hi"] })) {
    events2.push(ev);
  }
  const last2 = events2[events2.length - 1];
  assertEquals(last2.t, "error");
  if (last2.t === "error") {
    assert(last2.message.includes("pct exec transport failed"));
  }

  // 3. Cancellation closes stdin so guest watchdog sends SIGTERM cleanly.
  mode = "cancel";
  stdinClosed = false;
  killedSignal = undefined;
  const ac = new AbortController();
  const events3 = [];
  for await (
    const ev of provider.exec(target, {
      argv: ["sleep", "60"],
      signal: ac.signal,
    })
  ) {
    events3.push(ev);
    if (ev.t === "stdout") ac.abort();
  }
  assertEquals(stdinClosed, true);
  assertEquals(killedSignal, undefined);
  assertEquals(events3[events3.length - 1], {
    t: "exit",
    code: 143,
    signal: "SIGTERM",
  });
});

Deno.test("pct-exec: binary-safe sync (with maxBytes cap) and pull (with SHA-256 verification)", async () => {
  const receivedChunks: Uint8Array[] = [];
  const pullPayload = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x00,
    0x01,
    0x02,
    0xfe,
  ]);
  const expectedSha = createHash("sha256").update(pullPayload).digest("hex");

  let callType: "sync" | "pull" = "sync";
  let killed = false;

  const fakeSsh: SshSpawner = (args) => {
    const remoteCmd = args[args.length - 1];
    const hostScript = decodeRemotePosixScript(remoteCmd) ?? "";
    assert(hostScript.includes("'pct' 'exec' '201' '--' '/bin/sh' '-c'"));

    if (callType === "sync") {
      return {
        stdin: new WritableStream({
          write(chunk) {
            receivedChunks.push(new Uint8Array(chunk));
          },
        }),
        stdout: bytesStream([]),
        stderr: bytesStream([]),
        status: Promise.resolve({ code: 0 }),
        kill() {
          killed = true;
        },
      };
    }

    return {
      stdout: bytesStream([pullPayload.slice(0, 3), pullPayload.slice(3)]),
      stderr: bytesStream([]),
      status: Promise.resolve({ code: 0 }),
      kill() {
        killed = true;
      },
    };
  };

  const provider = createProxmoxLxcProvider({ managementSsh: fakeSsh });
  const target = sshStaticTarget();

  // Sync succeeds within maxBytes.
  callType = "sync";
  const tarChunk = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const syncRes = await provider.sync(target, {
    subdir: "src",
    stream: bytesStream([tarChunk]),
    maxBytes: 1024,
  });
  assertEquals(syncRes, { bytes: 6, destination: "/home/tester/work/src" });
  assertEquals(receivedChunks.length, 1);
  assertEquals(receivedChunks[0], tarChunk);

  // Sync rejects streams exceeding maxBytes and kills remote process.
  killed = false;
  await assertRejects(
    () =>
      provider.sync(target, {
        stream: bytesStream([new Uint8Array(32)]),
        maxBytes: 10,
      }),
    Error,
    "exceeded 10 bytes",
  );
  assertEquals(killed, true);

  // Pull streams binary chunks and verifies SHA-256 + exact byte size.
  callType = "pull";
  const pulledChunks: Uint8Array[] = [];
  let endEvent: { sha256: string; size: number } | undefined;
  for await (
    const ev of provider.pull(target, { path: "/home/tester/work/out.png" })
  ) {
    if (ev.t === "data") pulledChunks.push(decodeBase64(ev.d));
    if (ev.t === "end") endEvent = { sha256: ev.sha256, size: ev.size };
  }
  const combined = new Uint8Array(
    pulledChunks.reduce((n, c) => n + c.byteLength, 0),
  );
  let off = 0;
  for (const c of pulledChunks) {
    combined.set(c, off);
    off += c.byteLength;
  }
  assertEquals(combined, pullPayload);
  assertEquals(endEvent, { sha256: expectedSha, size: pullPayload.byteLength });
});

Deno.test("guestTransport 'ssh' with SSH management keeps management and guest SSH identities strictly separate", async () => {
  const guestCalls: Array<{ args: readonly string[] }> = [];
  const fakePct: PctRunner = (args) => {
    if (args[0] === "exec" && args[1] === "201") {
      return Promise.resolve({
        code: 0,
        stdout:
          "2: eth0@if9 inet 10.20.30.40/24 brd 10.20.30.255 scope global eth0\n",
        stderr: "",
      });
    }
    if (args[0] === "status") {
      return Promise.resolve({
        code: 0,
        stdout: "status: running\n",
        stderr: "",
      });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const fakeGuestSsh: SshSpawner = (args) => {
    guestCalls.push({ args });
    const remoteCmd = args[args.length - 1];
    const guestScript = decodeRemotePosixScript(remoteCmd) ?? "";
    const nonce = /otk_nonce='([a-f0-9]+)'/.exec(guestScript)?.[1] ?? "";
    return {
      stdin: new WritableStream(),
      stdout: bytesStream([new TextEncoder().encode("ok\n")]),
      stderr: bytesStream([
        new TextEncoder().encode(`\nOTK-EXIT:${nonce}:0:\n`),
      ]),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };

  const provider = createProxmoxLxcProvider({
    pct: fakePct,
    guestSsh: fakeGuestSsh,
  });
  const target = sshStaticTarget({
    guestTransport: "ssh",
    guestSshUser: "guest-tester",
    guestSshKeyPath: "/home/user/.ssh/guest_only_ed25519",
    guestPort: 2222,
  });

  const st = await provider.status(target);
  assertEquals(st.state, "running");
  assertEquals(st.address, "10.20.30.40");

  const events = [];
  for await (const ev of provider.exec(target, { argv: ["echo", "ok"] })) {
    events.push(ev);
  }
  assertEquals(events[events.length - 1], { t: "exit", code: 0 });
  assertEquals(guestCalls.length, 1);
  const sshArgs = guestCalls[0].args;
  assert(sshArgs.includes("guest-tester"));
  assert(sshArgs.includes("/home/user/.ssh/guest_only_ed25519"));
  assert(sshArgs.includes("10.20.30.40"));
  assert(sshArgs.includes("2222"));
  assert(!sshArgs.includes("otk-lxc"));
  assert(!sshArgs.includes("/home/user/.ssh/agora_ed25519"));
});

Deno.test("validateProxmoxLxcForkOverrides: validates integer cores/memory bounds and rejects unknown or malformed overrides", () => {
  assertEquals(validateProxmoxLxcForkOverrides(undefined), {});
  assertEquals(validateProxmoxLxcForkOverrides({}), {});
  assertEquals(validateProxmoxLxcForkOverrides({ cores: 1 }), { cores: 1 });
  assertEquals(validateProxmoxLxcForkOverrides({ cores: 32 }), { cores: 32 });
  assertEquals(validateProxmoxLxcForkOverrides({ memory: 256 }), {
    memory: 256,
  });
  assertEquals(validateProxmoxLxcForkOverrides({ memory: 65536 }), {
    memory: 65536,
  });
  assertEquals(
    validateProxmoxLxcForkOverrides({ cores: 2, memory: 2048 }),
    { cores: 2, memory: 2048 },
  );
  assertEquals(
    validateProxmoxLxcForkOverrides({ cores: "4", memory: "6144" }),
    { cores: 4, memory: 6144 },
  );

  for (
    const bad of [
      { cores: 0 },
      { cores: -1 },
      { cores: 33 },
      { cores: 2.5 },
      { cores: Number.NaN },
      { cores: Number.POSITIVE_INFINITY },
      { cores: null },
      { cores: "" },
      { cores: "0" },
      { cores: "2.5" },
      { cores: "abc" },
      { cores: true },
      { memory: 0 },
      { memory: 255 },
      { memory: 65537 },
      { memory: -512 },
      { memory: 1024.5 },
      { memory: null },
      { memory: "" },
      { memory: "2G" },
      { memory: false },
    ]
  ) {
    const err = assertThrows(
      () => validateProxmoxLxcForkOverrides(bad),
      TargetError,
    );
    assertEquals([err.code, err.status], ["invalid_override", 400]);
  }

  const unknownSingle = assertThrows(
    () => validateProxmoxLxcForkOverrides({ workspace: "/other" }),
    TargetError,
    "Unsupported Proxmox LXC fork override: workspace",
  );
  assertEquals([unknownSingle.code, unknownSingle.status], [
    "invalid_override",
    400,
  ]);

  const unknownMulti = assertThrows(
    () =>
      validateProxmoxLxcForkOverrides({
        size: "c-8",
        cores: 2,
        image: "debian",
      }),
    TargetError,
    "Unsupported Proxmox LXC fork overrides: image, size",
  );
  assertEquals([unknownMulti.code, unknownMulti.status], [
    "invalid_override",
    400,
  ]);
});
