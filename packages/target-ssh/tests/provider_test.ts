// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import type { TargetRecord } from "@otk/target-contract";
import {
  decodeRemotePosixScript,
  decodeRemotePowerShellScript,
} from "@otk/target-ssh-core";
import {
  createSshTargetProvider,
  type SshProcess,
  validateSshTargetConfig,
} from "../mod.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function extractNonce(script: string): string {
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script);
  assert(match, "expected otk_nonce in remote exec script");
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

Deno.test("validateSshTargetConfig validates Linux/macOS configs, normalizes port 22, and rejects unsafe inputs", () => {
  const linux = validateSshTargetConfig({
    host: "192.168.1.50",
    port: 22,
    workspace: "/home/tester/work/",
  });
  assertEquals(linux, {
    host: "192.168.1.50",
    sshUser: "tester",
    workspace: "/home/tester/work",
    platform: "linux",
  });

  const macos = validateSshTargetConfig({
    host: "antonych.home",
    port: 2222,
    sshUser: "builder",
    workspace: "/Users/builder/otk-work",
    sshKeyPath: "/home/user/.ssh/antonych_ed25519",
    knownHosts: "/home/user/.ssh/antonych_known_hosts",
    platform: "macos",
  });
  assertEquals(macos, {
    host: "antonych.home",
    port: 2222,
    sshUser: "builder",
    workspace: "/Users/builder/otk-work",
    sshKeyPath: "/home/user/.ssh/antonych_ed25519",
    knownHosts: "/home/user/.ssh/antonych_known_hosts",
    platform: "macos",
  });

  const windows = validateSshTargetConfig({
    host: "10.4.10.165",
    sshUser: "tester",
    workspace: "C:\\Users\\tester\\work\\",
    sshKeyPath: "/home/user/.ssh/id_vm-agent",
    knownHosts: "/home/user/.ssh/known_hosts",
    hostKeyAlias: "windows-test-815",
    platform: "windows",
  });
  assertEquals(windows, {
    host: "10.4.10.165",
    sshUser: "tester",
    workspace: "C:/Users/tester/work",
    sshKeyPath: "/home/user/.ssh/id_vm-agent",
    knownHosts: "/home/user/.ssh/known_hosts",
    hostKeyAlias: "windows-test-815",
    platform: "windows",
  });

  assertThrows(() => validateSshTargetConfig({ workspace: "/srv/work" }));
  assertThrows(() =>
    validateSshTargetConfig({ host: "root@evil.home", workspace: "/srv/work" })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "-oProxyCommand=x",
      workspace: "/srv/work",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({ host: "build.home", workspace: "/tmp/scratch" })
  );
  assertThrows(() =>
    validateSshTargetConfig({ host: "build.home", workspace: "relative/path" })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "build.home",
      workspace: "/srv/work",
      platform: "windows",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "build.home",
      workspace: "/srv/work",
      platform: "plan9",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "10.4.10.165",
      workspace: "C:/Users/tester/work",
      platform: "windows",
      hostKeyAlias: "-oProxyCommand=x",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "build.home",
      workspace: "/srv/work",
      sshKeyPath: "relative/key",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "build.home",
      workspace: "/srv/work",
      knownHosts: "relative/known_hosts",
    })
  );
  assertThrows(() =>
    validateSshTargetConfig({
      host: "build.home",
      workspace: "/srv/work",
      port: 70000,
    })
  );
});

Deno.test("SshTargetProvider exposes declarative descriptor and allowlist-only publicConfig", () => {
  const provider = createSshTargetProvider();
  assertEquals(provider.kind, "ssh-target");
  assertEquals(provider.descriptor.kind, "ssh-target");
  assertEquals(provider.descriptor.label, "SSH Host / LAN VM");
  assertEquals(provider.descriptor.modes, ["static"]);
  assertEquals(
    provider.descriptor.fields.map((f) => f.key),
    [
      "host",
      "port",
      "sshUser",
      "workspace",
      "sshKeyPath",
      "knownHosts",
      "hostKeyAlias",
      "platform",
    ],
  );
  assertEquals(provider.descriptor.supportedCapabilities, {});

  assertEquals(
    provider.publicConfig({
      host: "antonych.home",
      port: 2222,
      sshUser: "builder",
      workspace: "/Users/builder/work",
      sshKeyPath: "/home/user/.ssh/id_ed25519",
      knownHosts: "/home/user/.ssh/known_hosts",
      hostKeyAlias: "antonych-alias",
      platform: "macos",
      apiToken: "do-not-expose",
      password: "secret",
      __otkMode: "static",
    }),
    {
      host: "antonych.home",
      port: 2222,
      sshUser: "builder",
      workspace: "/Users/builder/work",
      sshKeyPath: "/home/user/.ssh/id_ed25519",
      knownHosts: "/home/user/.ssh/known_hosts",
      hostKeyAlias: "antonych-alias",
      platform: "macos",
    },
  );
});

Deno.test("SshTargetProvider supports Linux and macOS profiles (base64 -d vs base64 -D), status probes, exec/abort, sync, and SHA-256 pull", async () => {
  const calls: {
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  }[] = [];
  let syncedBytes = new Uint8Array();
  let aborted = false;
  const pullPayload = enc.encode("macos-artifact-payload-0123456789\n");

  const provider = createSshTargetProvider({
    ssh(args, options): SshProcess {
      calls.push({ args: [...args], env: { ...options.env } });
      const wrapped = args.at(-1) ?? "";
      const script = decodeRemotePosixScript(wrapped) ?? wrapped;

      if (script.includes("tar -x --no-same-owner")) {
        const chunks: Uint8Array[] = [];
        return {
          stdin: new WritableStream<Uint8Array>({
            write(chunk) {
              chunks.push(chunk);
            },
            close() {
              const total = chunks.reduce((n, c) => n + c.byteLength, 0);
              syncedBytes = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                syncedBytes.set(c, off);
                off += c.byteLength;
              }
            },
          }),
          stdout: new ReadableStream({ start: (c) => c.close() }),
          stderr: new ReadableStream({ start: (c) => c.close() }),
          status: Promise.resolve({ code: 0 }),
          kill() {
            aborted = true;
          },
        };
      }

      if (script.includes("exec cat --")) {
        return {
          stdout: new ReadableStream({
            start(c) {
              c.enqueue(pullPayload);
              c.close();
            },
          }),
          stderr: new ReadableStream({ start: (c) => c.close() }),
          status: Promise.resolve({ code: 0 }),
          kill() {
            aborted = true;
          },
        };
      }

      const nonce = extractNonce(script);
      if (script.includes("'sleep' '30'")) {
        let resolveStatus!: (v: { code: number; signal?: string }) => void;
        let closeOut!: () => void;
        let closeErr!: (trail: string) => void;
        const status = new Promise<{ code: number; signal?: string }>((r) => {
          resolveStatus = r;
        });
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode("running\n"));
            closeOut = () => c.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(c) {
            closeErr = (trail) => {
              c.enqueue(enc.encode(trail));
              c.close();
            };
          },
        });
        const stop = () => {
          if (aborted) return;
          aborted = true;
          closeOut();
          closeErr(`\nOTK-EXIT:${nonce}:143:SIGTERM\n`);
          resolveStatus({ code: 143, signal: "SIGTERM" });
        };
        return {
          stdin: new WritableStream<Uint8Array>({
            close() {
              stop();
            },
          }),
          stdout,
          stderr,
          status,
          kill() {
            stop();
          },
        };
      }

      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode("Darwin arm64\n"));
            c.close();
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`warn\n\nOTK-EXIT:${nonce}:0:\n`));
            c.close();
          },
        }),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    },
  });

  const macTarget: TargetRecord = {
    id: "antonych",
    label: "Antonych macOS Build Host",
    provider: "ssh-target",
    mode: "static",
    config: {
      host: "antonych.home",
      port: 2222,
      sshUser: "builder",
      workspace: "/Users/builder/otk",
      sshKeyPath: "/home/user/.ssh/antonych_ed25519",
      knownHosts: "/home/user/.ssh/antonych_known_hosts",
      platform: "macos",
    },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  // Status probe returns running on exit 0 and uses macOS base64 -D.
  const st = await provider.status(macTarget);
  assertEquals(st, {
    id: "antonych",
    state: "running",
    workspace: "/Users/builder/otk",
    address: "antonych.home",
  });
  const statusCall = calls[0];
  assert(pairPresent(statusCall.args, "-F", "/dev/null"));
  assert(
    pairPresent(statusCall.args, "-i", "/home/user/.ssh/antonych_ed25519"),
  );
  assert(pairPresent(statusCall.args, "-p", "2222"));
  assert(pairPresent(statusCall.args, "-l", "builder"));
  assert(statusCall.args.includes("IdentitiesOnly=yes"));
  assert(statusCall.args.includes("IdentityAgent=none"));
  assertEquals(statusCall.env.SSH_AUTH_SOCK, undefined);
  assert(
    statusCall.args.at(-1)?.includes("base64 -D"),
    "macOS platform must use BSD base64 -D",
  );
  assert(
    decodeRemotePosixScript(statusCall.args.at(-1) ?? "")?.includes("set -m"),
    "remote exec supervisor must use portable POSIX set -m",
  );

  // Linux target uses GNU base64 -d.
  const linuxTarget: TargetRecord = {
    ...macTarget,
    id: "lan-linux",
    config: {
      host: "192.168.1.44",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/lan_ed25519",
      platform: "linux",
    },
  };
  const linuxEvents = [];
  for await (
    const ev of provider.exec(linuxTarget, { argv: ["uname", "-s"] })
  ) {
    linuxEvents.push(ev);
  }
  assertEquals(linuxEvents.at(-1), { t: "exit", code: 0 });
  assert(
    calls.at(-1)!.args.at(-1)?.includes("base64 -d"),
    "Linux platform must use GNU base64 -d",
  );

  // macOS exec streams stdout/stderr and supports abort cancellation.
  const ac = new AbortController();
  const abortEvents = [];
  for await (
    const ev of provider.exec(macTarget, {
      argv: ["sleep", "30"],
      signal: ac.signal,
    })
  ) {
    abortEvents.push(ev);
    if (ev.t === "stdout") ac.abort();
  }
  assertEquals(aborted, true);
  assertEquals(abortEvents.at(-1), { t: "exit", code: 143, signal: "SIGTERM" });

  // macOS sync streams tar bytes and uses base64 -D.
  const tarData = enc.encode("mac-sync-tar-bytes");
  const syncRes = await provider.sync(macTarget, {
    subdir: "src",
    stream: new ReadableStream({
      start(c) {
        c.enqueue(tarData);
        c.close();
      },
    }),
  });
  assertEquals(syncRes, {
    bytes: tarData.byteLength,
    destination: "/Users/builder/otk/src",
  });
  assertEquals(syncedBytes, tarData);
  assert(calls.at(-1)!.args.at(-1)?.includes("base64 -D"));

  // macOS sync rejects escaping subdir.
  await assertRejects(() =>
    provider.sync(macTarget, {
      subdir: "../../etc",
      stream: new ReadableStream({ start: (c) => c.close() }),
    })
  );

  // macOS pull streams data + verified SHA-256 and uses base64 -D.
  const pulled: Uint8Array[] = [];
  let sha = "";
  let size = -1;
  for await (
    const ev of provider.pull(macTarget, {
      path: "/Users/builder/otk/out.bin",
    })
  ) {
    if (ev.t === "data") pulled.push(decodeBase64(ev.d));
    if (ev.t === "end") {
      sha = ev.sha256;
      size = ev.size;
    }
  }
  assertEquals(size, pullPayload.byteLength);
  assertEquals(
    sha,
    createHash("sha256").update(pullPayload).digest("hex"),
  );
  assertEquals(dec.decode(pulled[0]), dec.decode(pullPayload));
  assert(calls.at(-1)!.args.at(-1)?.includes("base64 -D"));
});

Deno.test("SshTargetProvider.status distinguishes unreachable/timeout (stopped) from auth/host-key failures (error)", async () => {
  const target: TargetRecord = {
    id: "lan-box",
    label: "LAN Box",
    provider: "ssh-target",
    mode: "static",
    config: {
      host: "192.168.1.99",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/id_ed25519",
      platform: "linux",
    },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  // Connection refused -> stopped
  const refusedProvider = createSshTargetProvider({
    ssh(): SshProcess {
      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start: (c) => c.close() }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(
              enc.encode(
                "ssh: connect to host 192.168.1.99 port 22: Connection refused\n",
              ),
            );
            c.close();
          },
        }),
        status: Promise.resolve({ code: 255 }),
        kill() {},
      };
    },
  });
  const refused = await refusedProvider.status(target);
  assertEquals(refused.state, "stopped");
  assert(refused.detail?.includes("Connection refused"));

  // Permission denied -> error
  const authFailProvider = createSshTargetProvider({
    ssh(): SshProcess {
      return {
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
      };
    },
  });
  const authFail = await authFailProvider.status(target);
  assertEquals(authFail.state, "error");
  assert(authFail.detail?.includes("Permission denied"));

  // Bounded probe timeout -> stopped (does not hang)
  const slowProvider = createSshTargetProvider({
    statusTimeoutMs: 40,
    ssh(): SshProcess {
      let finish!: (v: { code: number; signal?: string }) => void;
      let closeOut!: () => void;
      let closeErr!: () => void;
      const status = new Promise<{ code: number; signal?: string }>((r) => {
        finish = r;
      });
      const done = () => {
        try {
          closeOut();
        } catch {
          // already closed
        }
        try {
          closeErr();
        } catch {
          // already closed
        }
        finish({ code: 255 });
      };
      return {
        stdin: new WritableStream({
          close() {
            done();
          },
        }),
        stdout: new ReadableStream({
          start(c) {
            closeOut = () => c.close();
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            closeErr = () => c.close();
          },
        }),
        status,
        kill() {
          done();
        },
      };
    },
  });
  const timedOut = await slowProvider.status(target);
  assertEquals(timedOut.state, "stopped");
  assert(timedOut.detail?.toLowerCase().includes("timed out"));
});

Deno.test("SshTargetProvider supports Windows platform status probe (cmd.exe /c exit 0) and HostKeyAlias", async () => {
  const seenArgs: string[][] = [];
  const provider = createSshTargetProvider({
    ssh(args): SshProcess {
      seenArgs.push([...args]);
      const bootstrap = decodeRemotePowerShellScript(args.at(-1) ?? "") ?? "";
      assert(bootstrap.includes("[Console]::In.ReadLine()"));
      assert((args.at(-1) ?? "").length < 2_000);
      const chunks: Uint8Array[] = [];
      let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const status = Promise.withResolvers<{ code: number }>();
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
            const decoded = dec.decode(
              decodeBase64(dec.decode(merged).trim()),
            );
            const match = /\$otk_nonce='([a-f0-9]+)'/.exec(decoded);
            assert(match, "expected Windows exec nonce");
            assert(decoded.includes("$otk_cmd='cmd.exe'"));
            assert(decoded.includes("$otk_args=@('/c', 'exit', '0')"));
            errCtrl.enqueue(enc.encode(`\nOTK-EXIT:${match[1]}:0:\n`));
            errCtrl.close();
            status.resolve({ code: 0 });
          },
        }),
        stdout: new ReadableStream({ start: (c) => c.close() }),
        stderr: new ReadableStream({
          start(c) {
            errCtrl = c;
          },
        }),
        status: status.promise,
        kill() {},
      };
    },
  });

  const target: TargetRecord = {
    id: "windows-test-815",
    label: "windows-test (VM 815)",
    provider: "ssh-target",
    mode: "static",
    config: {
      host: "10.4.10.165",
      sshUser: "tester",
      workspace: "C:/Users/tester/work",
      sshKeyPath: "/home/user/.ssh/id_vm-agent",
      knownHosts: "/home/user/.ssh/known_hosts",
      hostKeyAlias: "windows-test-815",
      platform: "windows",
    },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  const st = await provider.status(target);
  assertEquals(st, {
    id: "windows-test-815",
    state: "running",
    workspace: "C:/Users/tester/work",
    address: "10.4.10.165",
  });
  assert(pairPresent(seenArgs[0], "-o", "HostKeyAlias=windows-test-815"));
});
