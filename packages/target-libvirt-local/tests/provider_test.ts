// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import type { TargetRecord } from "@otk/target-contract";
import { decodeRemotePosixScript } from "@otk/target-ssh-core";
import {
  createLibvirtLocalProvider,
  parseDomainState,
  parseDomifaddrOutput,
  parseSnapshotListOutput,
  type SshProcess,
  validateLibvirtTargetConfig,
} from "../mod.ts";

function extractNonce(script: string): string {
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script);
  assert(match, "expected otk_nonce in remote exec script");
  return match[1];
}

Deno.test("validateLibvirtTargetConfig validates URIs, workspace, host, user, port, and optional SSH fields", () => {
  const session = validateLibvirtTargetConfig({
    domain: "iput-dev",
    workspace: "/home/tester/iput/",
  });
  assertEquals(session, {
    uri: "qemu:///session",
    domain: "iput-dev",
    sshUser: "tester",
    workspace: "/home/tester/iput",
  });

  const system = validateLibvirtTargetConfig({
    uri: "qemu:///system",
    domain: "vm-01",
    sshUser: "builder",
    workspace: "/srv/work",
    host: "192.168.122.40",
    port: 2222,
    sshKeyPath: "/home/user/.ssh/vm_ed25519",
    knownHosts: "/home/user/.ssh/vm_known_hosts",
  });
  assertEquals(system.uri, "qemu:///system");
  assertEquals(system.port, 2222);

  assertThrows(() =>
    validateLibvirtTargetConfig({
      uri: "qemu:///session?command=/bin/sh",
      domain: "vm",
      workspace: "/home/tester/work",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm",
      workspace: "/tmp/scratch",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm",
      workspace: "relative/path",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm",
      sshUser: "Bad User",
      workspace: "/home/tester/work",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm",
      host: "root@evil.example",
      workspace: "/home/tester/work",
    })
  );
});

Deno.test("LibvirtLocalProvider exposes declarative descriptor and allowlist-driven publicConfig", () => {
  const provider = createLibvirtLocalProvider();
  assertEquals(provider.descriptor.kind, "libvirt-local");
  assertEquals(provider.descriptor.modes, ["static", "pool"]);
  assertEquals(
    provider.descriptor.fields.map((f) => f.key),
    [
      "uri",
      "domain",
      "baseDomain",
      "cloneStrategy",
      "storageDir",
      "maxInstances",
      "maxTtlHours",
      "sshUser",
      "workspace",
      "host",
      "port",
      "sshKeyPath",
      "knownHosts",
      "hypervisorHost",
      "hypervisorPort",
      "hypervisorSshUser",
      "hypervisorSshKeyPath",
      "hypervisorKnownHosts",
    ],
  );
  const fieldByKey = new Map(
    provider.descriptor.fields.map((f) => [f.key, f]),
  );
  assertEquals(fieldByKey.get("domain")?.when, [
    { key: "mode", op: "eq", value: "static" },
  ]);
  for (
    const poolKey of [
      "baseDomain",
      "cloneStrategy",
      "storageDir",
      "maxInstances",
      "maxTtlHours",
    ]
  ) {
    assertEquals(fieldByKey.get(poolKey)?.when, [
      { key: "mode", op: "eq", value: "pool" },
    ]);
  }
  assertEquals(provider.descriptor.supportedCapabilities, {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  });

  // Allowlist strips any unknown, internal, or secret-bearing keys.
  assertEquals(
    provider.publicConfig({
      uri: "qemu:///session",
      domain: "vm-01",
      sshUser: "tester",
      workspace: "/home/tester/work",
      host: "192.168.122.10",
      apiToken: "secret-should-not-leak",
      __otkMode: "static",
      password: "nope",
    }),
    {
      uri: "qemu:///session",
      domain: "vm-01",
      sshUser: "tester",
      workspace: "/home/tester/work",
      host: "192.168.122.10",
    },
  );
});

Deno.test("virsh parsers handle domain states, domifaddr tables, and snapshot names", () => {
  assertEquals(parseDomainState("running\n"), "running");
  assertEquals(parseDomainState("shut off\n"), "stopped");
  assertEquals(parseDomainState("in shutdown\n"), "stopping");
  assertEquals(parseDomainState("crashed\n"), "error");
  assertEquals(parseDomainState("something-else\n"), "unknown");

  const table = ` Name       MAC address          Protocol     Address
-------------------------------------------------------------------------------
 lo         00:00:00:00:00:00    ipv4         127.0.0.1/8
 enp1s0     52:54:00:11:22:33    ipv4         192.168.122.42/24
`;
  assertEquals(parseDomifaddrOutput(table), "192.168.122.42");
  assertEquals(
    parseSnapshotListOutput("clean-base\n\nbefore-test\n"),
    [{ name: "clean-base" }, { name: "before-test" }],
  );
});

Deno.test("LibvirtLocalProvider executes status, lifecycle, snapshots, streaming exec/abort, sync, and SHA-256 pull via target-ssh-core", async () => {
  const virshCalls: string[][] = [];
  const sshCalls: string[][] = [];
  let running = false;
  let aborted = false;
  let syncedData = new Uint8Array();
  const remoteFile = new TextEncoder().encode("libvirt-pull-payload-987654\n");

  const provider = createLibvirtLocalProvider({
    virsh(args) {
      virshCalls.push([...args]);
      const cmd = args[2];
      if (cmd === "domstate") {
        return Promise.resolve({
          code: 0,
          stdout: running ? "running\n" : "shut off\n",
          stderr: "",
        });
      }
      if (cmd === "start") {
        running = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd === "shutdown") {
        running = false;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd === "domifaddr") {
        return Promise.resolve({
          code: 0,
          stdout: " enp1s0 52:54:00:aa:bb:cc ipv4 10.0.2.15/24\n",
          stderr: "",
        });
      }
      if (cmd === "snapshot-list") {
        return Promise.resolve({ code: 0, stdout: "snap-1\n", stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    ssh(args): SshProcess {
      sshCalls.push([...args]);
      const wrapped = args.at(-1) ?? "";
      const script = decodeRemotePosixScript(wrapped) ?? wrapped;

      if (script.includes("tar -x --no-same-owner")) {
        const chunks: Uint8Array[] = [];
        const stdin = new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(chunk);
          },
          close() {
            const total = chunks.reduce((n, c) => n + c.byteLength, 0);
            syncedData = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              syncedData.set(c, off);
              off += c.byteLength;
            }
          },
        });
        return {
          stdin,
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
              c.enqueue(remoteFile);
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
      if (script.includes("'sleep' '5'")) {
        let resolveStatus!: (v: { code: number; signal?: string }) => void;
        let closeOut!: () => void;
        let closeErr!: (trail: string) => void;
        const status = new Promise<{ code: number; signal?: string }>((r) => {
          resolveStatus = r;
        });
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("waiting\n"));
            closeOut = () => c.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(c) {
            closeErr = (trail) => {
              c.enqueue(new TextEncoder().encode(trail));
              c.close();
            };
          },
        });
        const finishAbort = () => {
          if (aborted) return;
          aborted = true;
          closeOut();
          closeErr(`\nOTK-EXIT:${nonce}:143:SIGTERM\n`);
          resolveStatus({ code: 143, signal: "SIGTERM" });
        };
        return {
          stdin: new WritableStream<Uint8Array>({
            close() {
              finishAbort();
            },
          }),
          stdout,
          stderr,
          status,
          kill() {
            finishAbort();
          },
        };
      }

      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("ok-out\n"));
          c.close();
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            new TextEncoder().encode(`ok-err\n\nOTK-EXIT:${nonce}:0:\n`),
          );
          c.close();
        },
      });
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout,
        stderr,
        status: Promise.resolve({ code: 0 }),
        kill() {
          aborted = true;
        },
      };
    },
  });

  const target: TargetRecord = {
    id: "iput",
    label: "iput VM",
    provider: "libvirt-local",
    config: {
      uri: "qemu:///session",
      domain: "iput-vm",
      sshUser: "tester",
      workspace: "/home/tester/iput",
    },
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: true, delete: true },
    },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  assertEquals((await provider.status(target)).state, "stopped");
  await provider.start(target);
  const st = await provider.status(target);
  assertEquals(st.state, "running");
  assertEquals(st.address, "10.0.2.15");

  const execEvents = [];
  for await (const ev of provider.exec(target, { argv: ["uname", "-a"] })) {
    execEvents.push(ev);
  }
  assertEquals(
    execEvents.find((e) => e.t === "stdout")?.d,
    "b2stb3V0Cg==",
  );
  assertEquals(
    new TextDecoder().decode(
      decodeBase64(execEvents.find((e) => e.t === "stderr")!.d),
    ),
    "ok-err\n",
  );
  assertEquals(execEvents.at(-1), { t: "exit", code: 0 });

  // In-flight abort closes stdin EOF and receives SIGTERM exit event.
  const ac = new AbortController();
  const abortEvents = [];
  for await (
    const ev of provider.exec(target, {
      argv: ["sleep", "5"],
      signal: ac.signal,
    })
  ) {
    abortEvents.push(ev);
    if (ev.t === "stdout") ac.abort();
  }
  assertEquals(aborted, true);
  assertEquals(abortEvents.at(-1), { t: "exit", code: 143, signal: "SIGTERM" });

  // Sync pipes bytes directly without host temp extraction.
  const tarBytes = new TextEncoder().encode("fake-tar-stream");
  const syncRes = await provider.sync(target, {
    subdir: "src",
    stream: new ReadableStream({
      start(c) {
        c.enqueue(tarBytes);
        c.close();
      },
    }),
  });
  assertEquals(syncRes, {
    bytes: tarBytes.byteLength,
    destination: "/home/tester/iput/src",
  });
  assertEquals(syncedData, tarBytes);
  await assertRejects(() =>
    provider.sync(target, {
      subdir: "../bad",
      stream: new ReadableStream({ start: (c) => c.close() }),
    })
  );

  // Pull streams data + verified SHA-256.
  const pulledChunks: Uint8Array[] = [];
  let endSha = "";
  let endSize = -1;
  for await (
    const ev of provider.pull(target, { path: "/home/tester/iput/out.bin" })
  ) {
    if (ev.t === "data") pulledChunks.push(decodeBase64(ev.d));
    if (ev.t === "end") {
      endSha = ev.sha256;
      endSize = ev.size;
    }
  }
  assertEquals(endSize, remoteFile.byteLength);
  assertEquals(
    endSha,
    createHash("sha256").update(remoteFile).digest("hex"),
  );
  assertEquals(pulledChunks[0], remoteFile);

  // Snapshots use explicit --name / --snapshotname flags.
  assertEquals(await provider.snapshots.list(target), [{ name: "snap-1" }]);
  await provider.snapshots.create(target, "s2");
  await provider.snapshots.revert(target, "s2");
  await provider.snapshots.delete(target, "s2");
  assert(
    virshCalls.some((c) =>
      c.includes("snapshot-create-as") && c.includes("--name") &&
      c.includes("s2")
    ),
  );
  assert(
    virshCalls.some((c) =>
      c.includes("snapshot-revert") && c.includes("--snapshotname") &&
      c.includes("s2")
    ),
  );
  await provider.stop(target);
  assertEquals((await provider.status(target)).state, "stopped");
  assert(sshCalls.length >= 4);
});
