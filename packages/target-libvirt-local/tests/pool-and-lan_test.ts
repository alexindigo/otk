// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { dirname, join } from "@std/path";
import { TargetError, type TargetRecord } from "@otk/target-contract";
import {
  decodeRemotePosixScript,
  type KnownHostsLease,
  KnownHostsStore,
} from "@otk/target-ssh-core";
import {
  assertPathStrictlyInsideDir,
  buildVirshUndefineArgs,
  createLibvirtLocalProvider,
  defaultRemoveLocalOverlayFile,
  ensureLocalUvmEvidence,
  formatOtkManagedMetadata,
  isOtkCloneDomainName,
  isPathStrictlyInsideDir,
  isUndefineCheckpointsError,
  isUndefineManagedSaveError,
  isUndefineNvramError,
  isUndefineSnapshotsError,
  libvirtPoolScanScopeKey,
  mapWithConcurrency,
  parseOtkManagedMetadata,
  parseUvmForkResult,
  runHypervisorCommandOverSsh,
  type SshProcess,
  undefineRetryFlagsForError,
  uvmForkArtifactPaths,
  validateLibvirtPoolConfig,
  validateLibvirtTargetConfig,
  validateStorageDir,
  virshEnv,
  type VirshOutput,
  virshUndefineDomain,
} from "../mod.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeStorageFixture(prefix: string): Promise<string> {
  return Deno.makeTempDir({ dir: validateStorageDir(Deno.cwd()), prefix });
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

function extractNonce(script: string): string {
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script) ??
    /OTK-EXIT:%s:%s:\\n' '([a-f0-9]+)'/.exec(script);
  assert(match, `expected nonce in script: ${script}`);
  return match[1];
}

interface FakeDomain {
  name: string;
  uuid: string;
  running: boolean;
  ip?: string;
  metadata?: string;
  snapshots?: number;
  checkpoints?: number;
  managedSave?: boolean;
  nvram?: boolean;
  disks: { target: string; source: string; device?: string; type?: string }[];
}

/** Stateful fake libvirt hypervisor handling virsh + virt-clone + uvm-fork. */
function createStatefulFakeLibvirt(
  initialDomains: FakeDomain[] = [],
  uvmStorageRoot?: string,
) {
  const domains = new Map<string, FakeDomain>(
    initialDomains.map((d) => [d.name, { ...d, disks: [...d.disks] }]),
  );
  const virshCalls: string[][] = [];
  const commandCalls: {
    program: string;
    args: string[];
    env?: Readonly<Record<string, string>>;
  }[] = [];
  let uuidCounter = 1;

  function nextUuid(): string {
    const hex = String(uuidCounter++).padStart(12, "0");
    return `11111111-2222-3333-4444-${hex}`;
  }

  function handleVirsh(args: readonly string[]): Promise<VirshOutput> {
    virshCalls.push([...args]);
    // args starts with ["-c", uri, cmd, ...]
    const cmd = args[2];
    const rest = args.slice(3);

    if (cmd === "list") {
      return Promise.resolve({
        code: 0,
        stdout: [...domains.keys()].join("\n") + "\n",
        stderr: "",
      });
    }

    if (cmd === "domuuid") {
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: `${dom.uuid}\n`,
        stderr: "",
      });
    }

    if (cmd === "domstate") {
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: dom.running ? "running\n" : "shut off\n",
        stderr: "",
      });
    }

    if (cmd === "start") {
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      dom.running = true;
      dom.ip ??= `192.168.122.${100 + uuidCounter}`;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "shutdown" || cmd === "destroy") {
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      dom.running = false;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "undefine") {
      assert(
        !args.includes("--remove-all-storage"),
        "MUST NEVER pass --remove-all-storage to virsh undefine",
      );
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      if (dom.managedSave && !rest.includes("--managed-save")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            `error: Failed to undefine domain '${name}'\nerror: Requested operation is not valid: Refusing to undefine while domain managed save image exists\n`,
        });
      }
      if (
        (dom.snapshots ?? 0) > 0 && !rest.includes("--snapshots-metadata")
      ) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            `error: Failed to undefine domain '${name}'\nerror: Requested operation is not valid: cannot delete inactive domain with ${dom.snapshots} snapshots\n`,
        });
      }
      if (
        (dom.checkpoints ?? 0) > 0 && !rest.includes("--checkpoints-metadata")
      ) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            `error: Failed to undefine domain '${name}'\nerror: Requested operation is not valid: cannot delete inactive domain with ${dom.checkpoints} checkpoints\n`,
        });
      }
      if (dom.nvram && !rest.includes("--nvram")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            `error: Failed to undefine domain '${name}'\nerror: Requested operation is not valid: Cannot undefine domain with NVRAM/varstore\n`,
        });
      }
      domains.delete(name);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "domifaddr") {
      const name = rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom || !dom.running || !dom.ip) {
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      return Promise.resolve({
        code: 0,
        stdout: ` enp1s0 52:54:00:aa:bb:cc ipv4 ${dom.ip}/24\n`,
        stderr: "",
      });
    }

    if (cmd === "domblklist") {
      const idx = rest.indexOf("--domain");
      const name = idx >= 0 ? rest[idx + 1] : rest.at(-1)!;
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      const rows = [
        " Type   Device   Target   Source",
        "------------------------------------------------",
        ...dom.disks.map((d) =>
          ` ${d.type ?? "file"}   ${
            d.device ?? "disk"
          }     ${d.target}      ${d.source}`
        ),
      ];
      return Promise.resolve({
        code: 0,
        stdout: rows.join("\n") + "\n",
        stderr: "",
      });
    }

    if (cmd === "metadata") {
      const domIdx = rest.indexOf("--domain");
      const name = domIdx >= 0 ? rest[domIdx + 1] : "";
      const dom = domains.get(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      const setIdx = rest.indexOf("--set");
      if (setIdx >= 0) {
        dom.metadata = rest[setIdx + 1];
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (!dom.metadata) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "error: metadata not found: Requested metadata element is not present\n",
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: `${dom.metadata}\n`,
        stderr: "",
      });
    }

    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }

  async function handleCommand(
    program: string,
    args: readonly string[],
    options?: {
      readonly env?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<VirshOutput> {
    commandCalls.push({ program, args: [...args], env: options?.env });
    if (program === "mkdir") {
      const dir = args.at(-1)!;
      await Deno.mkdir(dir, { recursive: true }).catch(() => {});
      return { code: 0, stdout: "", stderr: "" };
    }
    if (program === "virt-clone") {
      const nameIdx = args.indexOf("--name");
      const origIdx = args.indexOf("--original");
      const cloneName = args[nameIdx + 1];
      const baseName = args[origIdx + 1];
      const base = domains.get(baseName);
      if (!base) {
        return {
          code: 1,
          stdout: "",
          stderr: `base domain ${baseName} not found`,
        };
      }
      const files: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--file" && args[i + 1]) files.push(args[i + 1]);
      }
      const disks = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        await Deno.writeTextFile(file, `overlay-for-${cloneName}-${i}`);
        disks.push({
          target: base.disks[i]?.target ?? `vd${String.fromCharCode(97 + i)}`,
          source: file,
          device: "disk",
          type: "file",
        });
      }
      domains.set(cloneName, {
        name: cloneName,
        uuid: nextUuid(),
        running: false,
        disks,
      });
      return { code: 0, stdout: `Clone '${cloneName}' created.\n`, stderr: "" };
    }
    if (program === "uvm-fork") {
      if (args.length !== 2 || args.includes("--storage-dir")) {
        return {
          code: 2,
          stdout: "",
          stderr: `unexpected uvm-fork args: ${args.join(" ")}`,
        };
      }
      const cloneName = args[1];
      const overlayDir = join(uvmStorageRoot ?? "/tmp/uvm-forks", cloneName);
      await Deno.mkdir(overlayDir, { recursive: true });
      const overlayFile = join(overlayDir, "vda.qcow2");
      await Deno.writeTextFile(overlayFile, `uvm-fork-overlay-${cloneName}`);
      await Deno.writeTextFile(join(overlayDir, "VARS.fd"), "nvram");
      await Deno.writeTextFile(join(overlayDir, "fork.json"), "{}");
      const uuid = nextUuid();
      domains.set(cloneName, {
        name: cloneName,
        uuid,
        running: true,
        ip: "192.168.122.99",
        disks: [
          { target: "vda", source: overlayFile, device: "disk", type: "file" },
          // Simulate an attached shared/read-only image OUTSIDE storageDir that must NEVER be deleted.
          {
            target: "vdb",
            source: "/var/lib/libvirt/shared/readonly-seed.img",
            device: "disk",
            type: "file",
          },
        ],
      });
      return {
        code: 0,
        stdout: JSON.stringify({
          ip: "192.168.122.99",
          mac: "52:54:00:aa:bb:cc",
          name: cloneName,
          public_pin: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest",
          receipt:
            `/home/user/.local/share/ark-user-vms/receipts/${cloneName}-${uuid}.json`,
          uuid,
        }),
        stderr: "",
      };
    }
    if (program === "uvm-cleanup") {
      const cloneName = args[0];
      domains.delete(cloneName);
      if (uvmStorageRoot) {
        await Deno.remove(join(uvmStorageRoot, cloneName), { recursive: true })
          .catch(() => {});
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }

  return { domains, virshCalls, commandCalls, handleVirsh, handleCommand };
}

Deno.test("Libvirt config validation enforces LAN hypervisor separation, non-numeric domains, pool bounds, and strict storageDir containment", () => {
  // Slice 1 `iput` config remains 100% backward compatible.
  assertEquals(
    validateLibvirtTargetConfig({
      uri: "qemu:///session",
      domain: "arch-iput",
      sshUser: "tester",
      workspace: "/home/tester/iput",
      host: "192.168.122.10",
      sshKeyPath: "/home/user/.ssh/iput_ed25519",
    }),
    {
      uri: "qemu:///session",
      domain: "arch-iput",
      sshUser: "tester",
      workspace: "/home/tester/iput",
      host: "192.168.122.10",
      sshKeyPath: "/home/user/.ssh/iput_ed25519",
    },
  );

  // Raw qemu+ssh:// URIs and numeric-only domains are rejected.
  assertThrows(() =>
    validateLibvirtTargetConfig({
      uri: "qemu+ssh://root@ark.home/system?command=/bin/sh",
      domain: "vm-a",
      workspace: "/home/tester/work",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "42",
      workspace: "/home/tester/work",
    })
  );

  // Partial LAN hypervisor config is rejected; complete structured LAN config passes.
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm-a",
      workspace: "/home/tester/work",
      hypervisorHost: "ark.home",
      hypervisorSshUser: "user",
    })
  );
  assertThrows(() =>
    validateLibvirtTargetConfig({
      domain: "vm-a",
      workspace: "/home/tester/work",
      hypervisorSshUser: "user",
    })
  );
  const lan = validateLibvirtTargetConfig({
    uri: "qemu:///system",
    domain: "vm-lan",
    sshUser: "guest",
    workspace: "/home/guest/work",
    host: "10.10.0.50",
    sshKeyPath: "/home/user/.ssh/guest_ed25519",
    hypervisorHost: "ark.home",
    hypervisorPort: 2222,
    hypervisorSshUser: "libvirt-op",
    hypervisorSshKeyPath: "/home/user/.ssh/ark_hv_ed25519",
    hypervisorKnownHosts: "/home/user/.ssh/ark_hv_known_hosts",
  });
  assertEquals(lan.hypervisorHost, "ark.home");
  assertEquals(lan.hypervisorPort, 2222);
  assertEquals(lan.hypervisorSshUser, "libvirt-op");
  assertEquals(lan.hypervisorSshKeyPath, "/home/user/.ssh/ark_hv_ed25519");

  // Pool config validation.
  const pool = validateLibvirtPoolConfig({
    uri: "qemu:///session",
    baseDomain: "arch-base",
    cloneStrategy: "virt-clone",
    storageDir: "/var/lib/otk/overlays/",
    maxInstances: 3,
    maxTtlHours: 6,
    sshUser: "tester",
    workspace: "/home/tester/work",
  });
  assertEquals(pool.storageDir, "/var/lib/otk/overlays");
  assertEquals(pool.maxInstances, 3);
  assertEquals(pool.maxTtlHours, 6);

  // Reject /tmp storageDir and unknown clone strategy.
  assertThrows(() =>
    validateLibvirtPoolConfig({
      baseDomain: "arch-base",
      cloneStrategy: "virt-clone",
      storageDir: "/tmp/overlays",
      workspace: "/home/tester/work",
    })
  );
  assertThrows(() =>
    validateLibvirtPoolConfig({
      baseDomain: "arch-base",
      cloneStrategy: "raw-copy",
      storageDir: "/var/lib/otk/overlays",
      workspace: "/home/tester/work",
    })
  );

  // Strict storageDir containment rejects traversal, exact dir, and sibling-prefix bypasses.
  assert(
    isPathStrictlyInsideDir(
      "/var/lib/otk/overlays",
      "/var/lib/otk/overlays/f-abc/vda.qcow2",
    ),
  );
  assert(
    !isPathStrictlyInsideDir(
      "/var/lib/otk/overlays",
      "/var/lib/otk/overlays",
    ),
  );
  assert(
    !isPathStrictlyInsideDir(
      "/var/lib/otk/overlays",
      "/var/lib/otk/overlays2/vda.qcow2",
    ),
  );
  assert(
    !isPathStrictlyInsideDir(
      "/var/lib/otk/overlays",
      "/var/lib/otk/overlays/../base.qcow2",
    ),
  );
  assertThrows(() =>
    assertPathStrictlyInsideDir(
      "/var/lib/otk/overlays",
      "/var/lib/libvirt/images/base.qcow2",
    )
  );

  // Metadata formatting and parsing round-trip.
  const xml = formatOtkManagedMetadata("f-0123456789ab", "install-abc");
  assertEquals(
    xml,
    '<managed instance="f-0123456789ab" install="install-abc"/>',
  );
  // Libvirt prefixes the `--key otk` namespace on storage; parser must accept both forms.
  assertEquals(
    parseOtkManagedMetadata(
      '<otk:managed xmlns:otk="https://otk.local/ns/compute-target/1" instance="f-0123456789ab" install="install-abc"/>',
    ),
    { instance: "f-0123456789ab", install: "install-abc" },
  );
  assertEquals(parseOtkManagedMetadata(xml), {
    instance: "f-0123456789ab",
    install: "install-abc",
  });
  assertEquals(
    parseOtkManagedMetadata(
      '<managed xmlns="https://otk.local/ns/compute-target/1" install="install-abc" instance="f-0123456789ab"/>',
    ),
    { instance: "f-0123456789ab", install: "install-abc" },
  );
});

Deno.test("LAN libvirt separates hypervisor SSH identity from guest SSH identity over hardened target-ssh-core", async () => {
  const sshLog: {
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly script: string;
  }[] = [];

  const provider = createLibvirtLocalProvider({
    ssh(args, options): SshProcess {
      const wrapped = args.at(-1) ?? "";
      const script = decodeRemotePosixScript(wrapped) ?? wrapped;
      sshLog.push({ args: [...args], env: { ...options.env }, script });
      const nonce = extractNonce(script);

      let out = "";
      if (script.includes("'virsh'") && script.includes("'domuuid'")) {
        out = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\n";
      } else if (script.includes("'virsh'") && script.includes("'domstate'")) {
        out = "running\n";
      } else if (script.includes("'virsh'") && script.includes("'domifaddr'")) {
        out = " enp1s0 52:54:00:11:22:33 ipv4 10.20.30.40/24\n";
      } else if (script.includes("'uname'")) {
        out = "guest-linux\n";
      }

      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({
          start(c) {
            if (out) c.enqueue(enc.encode(out));
            c.close();
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`\nOTK-EXIT:${nonce}:0:\n`));
            c.close();
          },
        }),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    },
  });

  const target: TargetRecord = {
    id: "lan-ark-vm",
    label: "Ark LAN VM",
    provider: "libvirt-local",
    mode: "static",
    config: {
      uri: "qemu:///system",
      domain: "ark-builder",
      sshUser: "guest-tester",
      workspace: "/home/guest-tester/work",
      port: 2200,
      sshKeyPath: "/home/user/.ssh/guest_only_ed25519",
      knownHosts: "/home/user/.ssh/guest_known_hosts",
      hypervisorHost: "ark.home",
      hypervisorPort: 2222,
      hypervisorSshUser: "hv-operator",
      hypervisorSshKeyPath: "/home/user/.ssh/hv_only_ed25519",
      hypervisorKnownHosts: "/home/user/.ssh/hv_known_hosts",
    },
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  const st = await provider.status(target);
  assertEquals(st.state, "running");
  assertEquals(st.address, "10.20.30.40");

  let guestOut = "";
  for await (const ev of provider.exec(target, { argv: ["uname", "-a"] })) {
    if (ev.t === "stdout") guestOut += dec.decode(decodeBase64(ev.d));
  }
  assertEquals(guestOut, "guest-linux\n");

  const hvCalls = sshLog.filter((c) => c.script.includes("'virsh'"));
  const guestCalls = sshLog.filter((c) => c.script.includes("'uname'"));
  assert(
    hvCalls.length >= 3,
    "expected virsh calls routed over hypervisor SSH",
  );
  assertEquals(guestCalls.length, 1);

  for (const c of hvCalls) {
    assert(pairPresent(c.args, "-l", "hv-operator"));
    assert(pairPresent(c.args, "-i", "/home/user/.ssh/hv_only_ed25519"));
    assert(pairPresent(c.args, "-p", "2222"));
    assert(
      c.args.includes("UserKnownHostsFile=/home/user/.ssh/hv_known_hosts"),
    );
    assert(c.args.includes("ark.home"));
    assertEquals(c.env.SSH_AUTH_SOCK, undefined);
    assert(!c.args.includes("/home/user/.ssh/guest_only_ed25519"));
  }

  const g = guestCalls[0];
  assert(pairPresent(g.args, "-l", "guest-tester"));
  assert(pairPresent(g.args, "-i", "/home/user/.ssh/guest_only_ed25519"));
  assert(pairPresent(g.args, "-p", "2200"));
  assert(
    g.args.includes("UserKnownHostsFile=/home/user/.ssh/guest_known_hosts"),
  );
  assert(g.args.includes("10.20.30.40"));
  assertEquals(g.env.SSH_AUTH_SOCK, undefined);
  assert(!g.args.includes("/home/user/.ssh/hv_only_ed25519"));
});

for (const cancel of [false, true]) {
  Deno.test(
    cancel
      ? "LAN libvirt releases the SSH lease on cancellation during acquisition without spawning"
      : "LAN libvirt releases the SSH lease when spawning throws",
    async function () {
      const controller = new AbortController();
      const cancelled = new DOMException(
        "Cancelled during acquire",
        "AbortError",
      );
      const spawnFailure = new Error("SSH spawn failed");
      let released = 0;
      let spawned = 0;
      class FixtureKnownHostsStore extends KnownHostsStore {
        override acquire(): Promise<KnownHostsLease> {
          if (cancel) controller.abort(cancelled);
          return Promise.resolve({
            hostKeyPolicy: "accept-new",
            tryCommitEarly: () => Promise.resolve(false),
            commit: () => Promise.resolve(),
            release() {
              released++;
            },
          });
        }
      }
      const knownHostsStore = new FixtureKnownHostsStore(Deno.cwd());
      const failure = await assertRejects(() =>
        runHypervisorCommandOverSsh(
          function spawn() {
            spawned++;
            throw spawnFailure;
          },
          {
            hypervisorHost: "hypervisor.test",
            hypervisorSshUser: "tester",
            hypervisorSshKeyPath: "/home/tester/hypervisor-key",
          },
          "virsh",
          ["list"],
          { knownHostsStore, signal: controller.signal },
        )
      );
      assertStrictEquals(failure, cancel ? cancelled : spawnFailure);
      assertEquals(spawned, cancel ? 0 : 1);
      assertEquals(released, 1);
    },
  );
}

Deno.test("Lazy UUID pinning records UUID in validateConfig/runtime and rejects domain UUID mismatch", async () => {
  const fake = createStatefulFakeLibvirt([
    {
      name: "pinned-vm",
      uuid: "aaaaaaaa-1111-2222-3333-444444444444",
      running: true,
      ip: "192.168.122.15",
      disks: [],
    },
  ]);

  const provider = createLibvirtLocalProvider({
    virsh: fake.handleVirsh,
  });

  // validateConfig lazily pins UUID from live virsh domuuid.
  const validated = await provider.validateConfig({
    uri: "qemu:///session",
    domain: "pinned-vm",
    workspace: "/home/tester/work",
  });
  assertEquals(
    validated.domainUuid,
    "aaaaaaaa-1111-2222-3333-444444444444",
  );

  const target: TargetRecord = {
    id: "t-pinned",
    label: "Pinned VM",
    provider: "libvirt-local",
    mode: "static",
    config: validated,
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  assertEquals((await provider.status(target)).state, "running");

  // Simulate domain deletion + recreation with same name but different UUID.
  fake.domains.get("pinned-vm")!.uuid = "bbbbbbbb-1111-2222-3333-999999999999";

  const statusErr = await assertRejects(() => provider.status(target));
  assert(statusErr instanceof TargetError);
  assertEquals(statusErr.code, "uuid_mismatch");

  const startErr = await assertRejects(() => provider.start(target));
  assert(startErr instanceof TargetError);
  assertEquals(startErr.code, "uuid_mismatch");

  const validateErr = await assertRejects(() =>
    provider.validateConfig(
      {
        uri: "qemu:///session",
        domain: "pinned-vm",
        workspace: "/home/tester/work",
      },
      { existing: validated },
    )
  );
  assert(validateErr instanceof TargetError);
  assertEquals(validateErr.code, "uuid_mismatch");

  // Runtime lazy pinning also catches mismatch even when stored config lacked domainUuid.
  const unpinnedFake = createStatefulFakeLibvirt([
    {
      name: "legacy-iput",
      uuid: "cccccccc-1111-2222-3333-444444444444",
      running: true,
      ip: "192.168.122.25",
      disks: [],
    },
  ]);
  const legacyProvider = createLibvirtLocalProvider({
    virsh: unpinnedFake.handleVirsh,
  });
  const legacyTarget: TargetRecord = {
    ...target,
    id: "legacy-iput",
    config: {
      uri: "qemu:///session",
      domain: "legacy-iput",
      sshUser: "tester",
      workspace: "/home/tester/iput",
    },
  };
  assertEquals((await legacyProvider.status(legacyTarget)).state, "running");
  unpinnedFake.domains.get("legacy-iput")!.uuid =
    "dddddddd-1111-2222-3333-444444444444";
  const runtimeMismatch = await assertRejects(() =>
    legacyProvider.stop(legacyTarget)
  );
  assert(runtimeMismatch instanceof TargetError);
  assertEquals(runtimeMismatch.code, "uuid_mismatch");
});

Deno.test("Libvirt pool fork/destroy/listManaged tracks overlays strictly under storageDir, enforces metadata+UUID checks, and never touches base images", async () => {
  const root = await makeStorageFixture("otk-libvirt-pool-");
  try {
    assertEquals(dirname(root), Deno.cwd());
    const baseDir = join(root, "bases");
    const storageDir = join(root, "overlays");
    await Deno.mkdir(baseDir, { recursive: true });
    await Deno.mkdir(storageDir, { recursive: true });
    const baseDisk = join(baseDir, "arch-base.qcow2");
    await Deno.writeTextFile(baseDisk, "PRISTINE-BASE-IMAGE-DO-NOT-DELETE");

    const fake = createStatefulFakeLibvirt([
      {
        name: "arch-base",
        uuid: "00000000-0000-0000-0000-000000000001",
        running: false,
        disks: [
          { target: "vda", source: baseDisk, device: "disk", type: "file" },
          {
            target: "sda",
            source: "/iso/cloud-init.iso",
            device: "cdrom",
            type: "file",
          },
        ],
      },
      {
        name: "unmanaged-user-vm",
        uuid: "00000000-0000-0000-0000-000000000002",
        running: true,
        disks: [{
          target: "vda",
          source: baseDisk,
          device: "disk",
          type: "file",
        }],
      },
      {
        name: "other-install-fork",
        uuid: "00000000-0000-0000-0000-000000000003",
        running: true,
        metadata: formatOtkManagedMetadata("f-999999999999", "install-other"),
        disks: [],
      },
    ], storageDir);

    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner: fake.handleCommand,
      ipDiscoveryAttempts: 2,
      ipDiscoveryDelayMs: 0,
    });

    const poolRecord: TargetRecord = {
      id: "arch-pool",
      label: "Arch Build Pool",
      provider: "libvirt-local",
      mode: "pool",
      config: {
        uri: "qemu:///session",
        baseDomain: "arch-base",
        cloneStrategy: "virt-clone",
        storageDir,
        maxInstances: 4,
        maxTtlHours: 8,
        sshUser: "tester",
        workspace: "/home/tester/work",
      },
      capabilities: { lifecycle: { start: true, stop: true } },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const overridesError = await assertRejects(
      () =>
        provider.pool.fork(poolRecord, {
          instanceID: "f-111111111111",
          installID: "install-alpha",
          ttlExpiresAt: Date.now() + 3_600_000,
          overrides: { workspace: "/other" },
        }),
      TargetError,
      "Pool provider libvirt-local does not support fork overrides: workspace",
    );
    assertEquals([overridesError.code, overridesError.status], [
      "invalid_request",
      400,
    ]);
    assert(!fake.domains.has("otk-f-111111111111"));

    // Fork 1 via virt-clone; an empty override object keeps the pool defaults.
    const fork1 = await provider.pool.fork(poolRecord, {
      instanceID: "f-111111111111",
      installID: "install-alpha",
      ttlExpiresAt: Date.now() + 3_600_000,
      overrides: {},
    });

    assertEquals(fork1.config.domain, "otk-f-111111111111");
    assertEquals(fork1.config.domainUuid, fork1.externalRef);
    assert(
      typeof fork1.config.host === "string" &&
        fork1.config.host.startsWith("192.168.122."),
    );
    const tracked1 = fork1.destroyMeta.overlayPaths as string[];
    assertEquals(tracked1, [join(storageDir, "f-111111111111", "vda.qcow2")]);
    await Deno.stat(tracked1[0]); // Overlay disk exists on disk.

    // Domain XML metadata was written unprefixed so libvirt stores well-formed <otk:managed .../>.
    assertEquals(
      fake.domains.get("otk-f-111111111111")?.metadata,
      '<managed instance="f-111111111111" install="install-alpha"/>',
    );

    // Fork 2 via uvm-fork excludes external shared disk from tracked overlays.
    const uvmPool: TargetRecord = {
      ...poolRecord,
      id: "uvm-pool",
      config: {
        ...poolRecord.config,
        cloneStrategy: "uvm-fork",
      },
    };
    const fork2 = await provider.pool.fork(uvmPool, {
      instanceID: "f-222222222222",
      installID: "install-alpha",
      ttlExpiresAt: Date.now() + 3_600_000,
    });
    const tracked2 = fork2.destroyMeta.overlayPaths as string[];
    assertEquals(tracked2, [
      join(storageDir, "otk-f-222222222222", "vda.qcow2"),
    ]);
    assertEquals(fork2.config.host, "192.168.122.99");
    assertEquals(fork2.destroyMeta.cloneStrategy, "uvm-fork");
    const uvmForkCall = fake.commandCalls.find((c) => c.program === "uvm-fork");
    assert(uvmForkCall);
    assertEquals(uvmForkCall.args, ["arch-base", "otk-f-222222222222"]);
    assert(uvmForkCall.env?.PATH?.includes("/bin"));

    // listManaged returns ONLY domains owned by install-alpha (ignoring unmanaged & other-install).
    const managed = await provider.pool.listManaged!(
      poolRecord,
      "install-alpha",
    );
    assertEquals(
      managed.map((m) => m.instanceID).sort(),
      ["f-111111111111", "f-222222222222"],
    );

    // Refuses to destroy non-OTK domain (missing <otk:managed>).
    const unmanagedErr = await assertRejects(() =>
      provider.pool.destroy(
        {
          uri: "qemu:///session",
          uuid: "00000000-0000-0000-0000-000000000002",
          domain: "unmanaged-user-vm",
          overlayPaths: [],
          storageDir,
          installID: "install-alpha",
          instanceID: "f-fake00000000",
        },
        "00000000-0000-0000-0000-000000000002",
      )
    );
    assert(unmanagedErr instanceof TargetError);
    assertEquals(unmanagedErr.code, "ownership_mismatch");
    assert(fake.domains.has("unmanaged-user-vm"));

    // Refuses to destroy domain belonging to another OTK install.
    const otherInstallErr = await assertRejects(() =>
      provider.pool.destroy(
        {
          uri: "qemu:///session",
          uuid: "00000000-0000-0000-0000-000000000003",
          domain: "other-install-fork",
          overlayPaths: [],
          storageDir,
          installID: "install-alpha",
          instanceID: "f-999999999999",
        },
        "00000000-0000-0000-0000-000000000003",
      )
    );
    assert(otherInstallErr instanceof TargetError);
    assertEquals(otherInstallErr.code, "ownership_mismatch");
    assert(fake.domains.has("other-install-fork"));

    // Refuses to destroy when UUID / externalRef mismatches.
    const uuidMismatchErr = await assertRejects(() =>
      provider.pool.destroy(
        fork1.destroyMeta,
        "ffffffff-ffff-ffff-ffff-ffffffffffff",
      )
    );
    assert(uuidMismatchErr instanceof TargetError);
    assertEquals(uuidMismatchErr.code, "destroy_mismatch");
    assert(fake.domains.has("otk-f-111111111111"));

    // Refuses to touch any overlay path outside storageDir (e.g. base backing image!).
    const unsafePathErr = await assertRejects(() =>
      provider.pool.destroy(
        {
          ...fork1.destroyMeta,
          overlayPaths: [baseDisk],
        },
        fork1.externalRef,
      )
    );
    assert(unsafePathErr instanceof TargetError);
    assertEquals(unsafePathErr.code, "unsafe_storage_path");
    assertEquals(
      await Deno.readTextFile(baseDisk),
      "PRISTINE-BASE-IMAGE-DO-NOT-DELETE",
    );

    // Valid destroy stops + undefines WITHOUT --remove-all-storage and deletes ONLY tracked overlays!
    await provider.pool.destroy(fork1.destroyMeta, fork1.externalRef);
    assert(!fake.domains.has("otk-f-111111111111"));
    await assertRejects(() => Deno.stat(tracked1[0]), Deno.errors.NotFound);
    // Base backing image remains completely untouched!
    assertEquals(
      await Deno.readTextFile(baseDisk),
      "PRISTINE-BASE-IMAGE-DO-NOT-DELETE",
    );

    // Destroy is idempotent if domain & overlay are already gone.
    await provider.pool.destroy(fork1.destroyMeta, fork1.externalRef);

    // Destroy fork2 via listManaged orphan record.
    const remaining = await provider.pool.listManaged!(
      poolRecord,
      "install-alpha",
    );
    assertEquals(remaining.length, 1);
    assertEquals(remaining[0].instanceID, "f-222222222222");
    await provider.pool.destroy(
      remaining[0].destroyMeta,
      remaining[0].externalRef,
    );
    assert(!fake.domains.has("otk-f-222222222222"));
    await assertRejects(() => Deno.stat(tracked2[0]), Deno.errors.NotFound);
    assertEquals(
      (await provider.pool.listManaged!(poolRecord, "install-alpha")).length,
      0,
    );

    // Verify virsh undefine NEVER passed --remove-all-storage.
    const undefineCalls = fake.virshCalls.filter((c) => c.includes("undefine"));
    assertEquals(undefineCalls.length, 2);
    for (const call of undefineCalls) {
      assert(!call.includes("--remove-all-storage"));
    }
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("LAN libvirt pool runs fork, listManaged, and safe destroy over hardened hypervisor SSH", async () => {
  const hvScripts: string[] = [];
  const hvArgsLog: string[][] = [];
  let running = false;
  let defined = false;
  let metadata = "";
  const uuid = "eeeeeeee-1111-2222-3333-444444444444";

  const provider = createLibvirtLocalProvider({
    ipDiscoveryAttempts: 1,
    ipDiscoveryDelayMs: 0,
    ssh(args): SshProcess {
      hvArgsLog.push([...args]);
      const wrapped = args.at(-1) ?? "";
      const script = decodeRemotePosixScript(wrapped) ?? wrapped;
      hvScripts.push(script);
      const nonce = extractNonce(script);

      let out = "";
      let err = "";
      let code = 0;

      if (script.includes("'virt-clone'")) {
        defined = true;
      } else if (
        script.includes("'virsh'") && script.includes("'domblklist'")
      ) {
        out =
          " Type Device Target Source\n----\n file disk vda /srv/otk-overlays/f-lan000000001/vda.qcow2\n";
      } else if (
        script.includes("'virsh'") && script.includes("'metadata'") &&
        script.includes("'--set'")
      ) {
        const m = /'(<(?:otk:)?managed[^']+)'/.exec(script);
        metadata = m ? m[1] : "";
      } else if (script.includes("'virsh'") && script.includes("'metadata'")) {
        if (defined && metadata) {
          out = `${metadata}\n`;
        } else {
          code = 1;
          err = "error: metadata not found\n";
        }
      } else if (script.includes("'virsh'") && script.includes("'start'")) {
        running = true;
      } else if (script.includes("'virsh'") && script.includes("'domstate'")) {
        out = running ? "running\n" : "shut off\n";
      } else if (script.includes("'virsh'") && script.includes("'domuuid'")) {
        if (defined) {
          out = `${uuid}\n`;
        } else {
          code = 1;
          err = "error: failed to get domain\n";
        }
      } else if (script.includes("'virsh'") && script.includes("'domifaddr'")) {
        out = " enp1s0 52:54:00:aa:bb:cc ipv4 10.99.0.12/24\n";
      } else if (script.includes("'virsh'") && script.includes("'list'")) {
        out = defined ? "otk-f-lan000000001\n" : "\n";
      } else if (script.includes("'virsh'") && script.includes("'destroy'")) {
        running = false;
      } else if (script.includes("'virsh'") && script.includes("'undefine'")) {
        assert(!script.includes("--remove-all-storage"));
        defined = false;
      }

      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({
          start(c) {
            if (out) c.enqueue(enc.encode(out));
            c.close();
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`${err}\nOTK-EXIT:${nonce}:${code}:\n`));
            c.close();
          },
        }),
        status: Promise.resolve({ code }),
        kill() {},
      };
    },
  });

  const lanPool: TargetRecord = {
    id: "lan-pool",
    label: "LAN Ark Pool",
    provider: "libvirt-local",
    mode: "pool",
    config: {
      uri: "qemu:///system",
      baseDomain: "arch-base",
      cloneStrategy: "virt-clone",
      storageDir: "/srv/otk-overlays",
      maxInstances: 2,
      maxTtlHours: 4,
      sshUser: "guest",
      workspace: "/home/guest/work",
      sshKeyPath: "/home/user/.ssh/guest_ed25519",
      hypervisorHost: "ark.home",
      hypervisorPort: 2222,
      hypervisorSshUser: "hv-op",
      hypervisorSshKeyPath: "/home/user/.ssh/hv_ed25519",
    },
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  const forked = await provider.pool.fork(lanPool, {
    instanceID: "f-lan000000001",
    installID: "install-lan",
    ttlExpiresAt: Date.now() + 3_600_000,
  });
  assertEquals(forked.externalRef, uuid);
  assertEquals(forked.config.host, "10.99.0.12");
  assertEquals(forked.config.hypervisorHost, "ark.home");
  assertEquals(forked.config.sshKeyPath, "/home/user/.ssh/guest_ed25519");
  assertEquals(
    forked.config.hypervisorSshKeyPath,
    "/home/user/.ssh/hv_ed25519",
  );

  const listed = await provider.pool.listManaged!(lanPool, "install-lan");
  assertEquals(listed.length, 1);
  assertEquals(listed[0].externalRef, uuid);

  await provider.pool.destroy(forked.destroyMeta, forked.externalRef);
  assertEquals(defined, false);
  assert(hvScripts.some((s) => s.includes("rm -f --")));
  for (const args of hvArgsLog) {
    assert(pairPresent(args, "-l", "hv-op"));
    assert(pairPresent(args, "-i", "/home/user/.ssh/hv_ed25519"));
    assert(!args.includes("/home/user/.ssh/guest_ed25519"));
  }
});

Deno.test("virshEnv for qemu:///session preserves XDG_RUNTIME_DIR, HOME, and adds $HOME/bin to PATH", () => {
  const prevPath = Deno.env.get("PATH");
  const prevHome = Deno.env.get("HOME");
  const prevXdg = Deno.env.get("XDG_RUNTIME_DIR");
  try {
    Deno.env.set("PATH", "/usr/local/bin:/usr/bin");
    Deno.env.set("HOME", "/home/arkuser");
    Deno.env.set("XDG_RUNTIME_DIR", "/run/user/1000");

    const sessionEnv = virshEnv("qemu:///session");
    assertEquals(sessionEnv.XDG_RUNTIME_DIR, "/run/user/1000");
    assertEquals(sessionEnv.HOME, "/home/arkuser");
    assertEquals(sessionEnv.PATH, "/usr/local/bin:/usr/bin:/home/arkuser/bin");
    assertEquals(sessionEnv.LC_ALL, "C");

    const systemEnv = virshEnv("qemu:///system");
    assertEquals(systemEnv.XDG_RUNTIME_DIR, undefined);
    assertEquals(systemEnv.HOME, undefined);
    assertEquals(systemEnv.PATH, "/usr/local/bin:/usr/bin");
  } finally {
    if (prevPath !== undefined) Deno.env.set("PATH", prevPath);
    if (prevHome !== undefined) Deno.env.set("HOME", prevHome);
    if (prevXdg !== undefined) Deno.env.set("XDG_RUNTIME_DIR", prevXdg);
    else Deno.env.delete("XDG_RUNTIME_DIR");
  }
});

Deno.test("parseUvmForkResult extracts ip and uuid from real Ark uvm-fork JSON output", () => {
  const parsed = parseUvmForkResult(
    JSON.stringify({
      ip: "192.168.122.44",
      mac: "52:54:00:11:22:33",
      name: "otk-f-abc",
      public_pin: "ssh-ed25519 AAAAC3...",
      receipt: "/home/user/.local/share/ark-user-vms/receipts/otk-f-abc.json",
      uuid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    }),
  );
  assertEquals(parsed.ip, "192.168.122.44");
  assertEquals(parsed.uuid, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assertEquals(parsed.overlayPaths, []);
});

Deno.test("uvm-fork destroy invokes uvm-cleanup with virshEnv only after verifying <otk:managed> metadata", async () => {
  const root = await makeStorageFixture("otk-uvm-cleanup-");
  try {
    assertEquals(dirname(root), Deno.cwd());
    const storageDir = join(root, "forks");
    await Deno.mkdir(storageDir, { recursive: true });
    const fake = createStatefulFakeLibvirt([], storageDir);
    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner: fake.handleCommand,
      ipDiscoveryAttempts: 1,
      ipDiscoveryDelayMs: 0,
    });
    const pool: TargetRecord = {
      id: "ark-uvm-pool",
      label: "Ark UVM Pool",
      provider: "libvirt-local",
      mode: "pool",
      config: {
        uri: "qemu:///session",
        baseDomain: "/home/user/vms/otk/bases/arch-niri-otk-tests-base",
        cloneStrategy: "uvm-fork",
        storageDir,
        maxInstances: 2,
        maxTtlHours: 4,
        sshUser: "tester",
        workspace: "/home/tester/otk",
      },
      capabilities: { lifecycle: { start: true, stop: true } },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const checkpoints: [string, Readonly<Record<string, unknown>>][] = [];
    const forked = await provider.pool.fork(pool, {
      instanceID: "f-uvm000000001",
      installID: "install-ark",
      ttlExpiresAt: Date.now() + 3_600_000,
      recordDestroyMeta(ref, meta) {
        if (checkpoints.length === 0) {
          assert(!fake.commandCalls.some((c) => c.program === "uvm-fork"));
        } else {
          assert(fake.domains.get("otk-f-uvm000000001")?.metadata);
        }
        checkpoints.push([ref, meta]);
      },
    });
    assertEquals(forked.config.host, "192.168.122.99");
    assertEquals(forked.destroyMeta.cloneStrategy, "uvm-fork");
    assertEquals(checkpoints, [[
      "pending:otk-f-uvm000000001",
      {
        provider: "libvirt-local",
        uri: "qemu:///session",
        domain: "otk-f-uvm000000001",
        pendingClone: true,
        overlayPaths: [],
        storageDir,
        installID: "install-ark",
        instanceID: "f-uvm000000001",
        cloneStrategy: "uvm-fork",
      },
    ], [forked.externalRef, forked.destroyMeta]]);

    // Ownership mismatch must refuse WITHOUT calling uvm-cleanup!
    const badMeta = { ...forked.destroyMeta, installID: "wrong-install" };
    await assertRejects(() =>
      provider.pool.destroy(badMeta, forked.externalRef)
    );
    assertEquals(
      fake.commandCalls.some((c) => c.program === "uvm-cleanup"),
      false,
    );

    // Valid destroy calls uvm-cleanup <cloneDomain> with virshEnv and removes fork dir (VARS.fd, fork.json, vda.qcow2).
    await provider.pool.destroy(forked.destroyMeta, forked.externalRef);
    const cleanupCall = fake.commandCalls.find((c) =>
      c.program === "uvm-cleanup"
    );
    assert(cleanupCall);
    assertEquals(cleanupCall.args, ["otk-f-uvm000000001"]);
    assert(cleanupCall.env !== undefined);
    assertEquals(fake.domains.has("otk-f-uvm000000001"), false);
    const forkDirExists = await Deno.stat(
      join(storageDir, "otk-f-uvm000000001"),
    )
      .then(() => true)
      .catch(() => false);
    assertEquals(forkDirExists, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

function forkCleanupPool(
  storageDir: string,
  cloneStrategy: "uvm-fork" | "virt-clone",
): TargetRecord {
  return {
    id: "cleanup-pool",
    label: "Cleanup Pool",
    provider: "libvirt-local",
    mode: "pool",
    config: {
      uri: "qemu:///session",
      baseDomain: "arch-base",
      cloneStrategy,
      storageDir,
      maxInstances: 2,
      maxTtlHours: 4,
      sshUser: "tester",
      workspace: "/home/tester/otk",
    },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

const CLEANUP_FORK = {
  instanceID: "f-cleanup00001",
  installID: "install-ark",
  ttlExpiresAt: 3_600_000,
};
const CLEANUP_DOMAIN = `otk-${CLEANUP_FORK.instanceID}`;
const UVM_CLEANUP_REFUSAL = {
  code: 1,
  stdout: "",
  stderr: "uvm-cleanup refused the incomplete receipt",
};

Deno.test("uvmForkArtifactPaths only returns known files under the named fork directory", () => {
  const storageDir = "/home/tester/vms/forks";
  assertEquals(
    uvmForkArtifactPaths(storageDir, CLEANUP_DOMAIN),
    ["vda.qcow2", "vdb.qcow2", "VARS.fd", "domain.xml", "fork.json"]
      .map((name) => join(storageDir, CLEANUP_DOMAIN, name)),
  );
  for (const domain of ["..", "../foreign", "otk-f-a/../../foreign", "/a"]) {
    assertThrows(() => uvmForkArtifactPaths(storageDir, domain));
  }
  assertThrows(() => uvmForkArtifactPaths("/", CLEANUP_DOMAIN));
});

Deno.test("local overlay unlink preserves nonempty subdirectories and refuses a symlink outside storage", async () => {
  const root = await makeStorageFixture("otk-unlink-");
  try {
    const storageDir = join(root, "forks");
    const forkDir = join(storageDir, CLEANUP_DOMAIN);
    const foreignDir = join(root, "foreign");
    const foreignDisk = join(foreignDir, "vda.qcow2");
    const overlay = join(forkDir, "vda.qcow2");
    const extra = join(forkDir, "operator-note");
    const alias = join(storageDir, "otk-f-foreign");
    await Deno.mkdir(forkDir, { recursive: true });
    await Deno.mkdir(foreignDir);
    await Deno.symlink(foreignDir, alias);
    await Deno.writeTextFile(foreignDisk, "preserve foreign disk");
    await Deno.writeTextFile(overlay, "delete overlay");
    await Deno.writeTextFile(extra, "preserve unknown file");

    await assertRejects(
      () => defaultRemoveLocalOverlayFile(storageDir, join(alias, "vda.qcow2")),
      Error,
      "resolves outside storageDir",
    );
    assertEquals(await Deno.readTextFile(foreignDisk), "preserve foreign disk");
    await defaultRemoveLocalOverlayFile(storageDir, overlay);
    await assertRejects(() => Deno.stat(overlay), Deno.errors.NotFound);
    assertEquals(await Deno.readTextFile(extra), "preserve unknown file");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fork rollback does not adopt a pre-existing guest or storage slot", async () => {
  const storageDir = await makeStorageFixture("otk-clone-collision-");
  try {
    const fake = createStatefulFakeLibvirt([{
      name: CLEANUP_DOMAIN,
      uuid: "11111111-2222-3333-4444-555555555555",
      running: true,
      disks: [],
    }], storageDir);
    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner: fake.handleCommand,
    });
    const pool = forkCleanupPool(storageDir, "uvm-fork");
    await assertRejects(
      () => provider.pool.fork(pool, CLEANUP_FORK),
      Error,
      "domain already exists",
    );
    assert(fake.domains.get(CLEANUP_DOMAIN)?.running);
    fake.domains.delete(CLEANUP_DOMAIN);

    const forkDir = join(storageDir, CLEANUP_DOMAIN);
    const receipt = join(forkDir, "fork.json");
    await Deno.mkdir(forkDir);
    await Deno.writeTextFile(receipt, "existing data");
    await assertRejects(
      () => provider.pool.fork(pool, CLEANUP_FORK),
      Error,
      "storage is not available",
    );
    assertEquals(await Deno.readTextFile(receipt), "existing data");
    assertEquals(fake.commandCalls, []);
  } finally {
    await Deno.remove(storageDir, { recursive: true });
  }
});

Deno.test("failed uvm-fork reclaims the partial guest, discovered disks, receipt, and host pin", async () => {
  const root = await makeStorageFixture("otk-uvm-failed-");
  try {
    const storageDir = join(root, "forks");
    const forkDir = join(storageDir, CLEANUP_DOMAIN);
    const extraDisk = join(forkDir, "custom.qcow2");
    const sharedDisk = join(root, "shared.qcow2");
    await Deno.writeTextFile(sharedDisk, "keep");
    const fake = createStatefulFakeLibvirt([], storageDir);
    const unpinCalls: (readonly string[])[] = [];
    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      async commandRunner(program, args, options) {
        if (program === "uvm-cleanup") return UVM_CLEANUP_REFUSAL;
        if (program === "ssh-keygen") unpinCalls.push(args);
        const result = await fake.handleCommand(program, args, options);
        if (program !== "uvm-fork") return result;
        await Deno.writeTextFile(join(forkDir, "domain.xml"), "<domain/>");
        await Deno.writeTextFile(join(forkDir, "vdb.qcow2"), "second disk");
        await Deno.writeTextFile(extraDisk, "discovered disk");
        fake.domains.get(CLEANUP_DOMAIN)!.disks.push(
          { target: "vdc", source: extraDisk },
          { target: "vdd", source: sharedDisk },
        );
        return { code: 1, stdout: "", stderr: "preserved-failed-fork" };
      },
    });

    await assertRejects(
      () =>
        provider.pool.fork(
          forkCleanupPool(storageDir, "uvm-fork"),
          CLEANUP_FORK,
        ),
      Error,
      "preserved-failed-fork",
    );
    assertEquals(
      fake.virshCalls.filter((args) => args.includes(CLEANUP_DOMAIN)).map(
        (args) => args[2],
      ).slice(-3),
      ["domblklist", "destroy", "undefine"],
    );
    assert(!fake.domains.has(CLEANUP_DOMAIN));
    await assertRejects(() => Deno.stat(forkDir), Deno.errors.NotFound);
    assertEquals(await Deno.readTextFile(sharedDisk), "keep");
    assertEquals(unpinCalls, [[
      "-R",
      CLEANUP_DOMAIN,
      "-f",
      join(Deno.env.get("HOME")!, ".ssh", "known_hosts"),
    ]]);
    assert((await Deno.stat(storageDir)).isDirectory);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("aborted virt-clone reclaims its planned overlay even without a defined guest", async () => {
  const storageDir = await makeStorageFixture("otk-virt-clone-aborted-");
  try {
    const fake = createStatefulFakeLibvirt();
    const abort = new AbortController();
    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      async commandRunner(program, args, options) {
        if (program !== "virt-clone") {
          return await fake.handleCommand(program, args, options);
        }
        await Deno.writeTextFile(args[args.indexOf("--file") + 1], "partial");
        abort.abort();
        options?.signal?.throwIfAborted();
        throw new Error("expected the clone signal to be aborted");
      },
    });

    await assertRejects(
      () =>
        provider.pool.fork(
          forkCleanupPool(storageDir, "virt-clone"),
          CLEANUP_FORK,
          abort.signal,
        ),
      DOMException,
      "aborted",
    );
    await assertRejects(
      () => Deno.stat(join(storageDir, CLEANUP_FORK.instanceID)),
      Deno.errors.NotFound,
    );
    assert((await Deno.stat(storageDir)).isDirectory);
  } finally {
    await Deno.remove(storageDir, { recursive: true });
  }
});

for (const alreadyUndefined of [false, true]) {
  Deno.test(`uvm-fork destroy removes fallback artifacts and pin (already undefined: ${alreadyUndefined})`, async () => {
    const storageDir = await makeStorageFixture("otk-uvm-fallback-");
    try {
      const fake = createStatefulFakeLibvirt([], storageDir);
      const forkDir = join(storageDir, CLEANUP_DOMAIN);
      const fallbackCalls: { program: string; args: readonly string[] }[] = [];
      const provider = createLibvirtLocalProvider({
        virsh: fake.handleVirsh,
        commandRunner(program, args, options) {
          if (program === "uvm-cleanup" || program === "ssh-keygen") {
            fallbackCalls.push({ program, args });
          }
          return program === "uvm-cleanup"
            ? Promise.resolve(UVM_CLEANUP_REFUSAL)
            : fake.handleCommand(program, args, options);
        },
      });
      const forked = await provider.pool.fork(
        forkCleanupPool(storageDir, "uvm-fork"),
        CLEANUP_FORK,
      );
      await Deno.writeTextFile(join(forkDir, "domain.xml"), "<domain/>");
      await Deno.writeTextFile(join(forkDir, "vdb.qcow2"), "second disk");
      if (alreadyUndefined) fake.domains.delete(CLEANUP_DOMAIN);
      fake.virshCalls.length = 0;

      await provider.pool.destroy(forked.destroyMeta, forked.externalRef);

      assert(!fake.domains.has(CLEANUP_DOMAIN));
      await assertRejects(() => Deno.stat(forkDir), Deno.errors.NotFound);
      assertEquals(
        fake.virshCalls.map((args) => args[2]),
        alreadyUndefined
          ? ["domuuid"]
          : ["domuuid", "metadata", "destroy", "undefine"],
      );
      assertEquals(
        fallbackCalls.map(({ program }) => program),
        alreadyUndefined ? ["ssh-keygen"] : ["uvm-cleanup", "ssh-keygen"],
      );
      assertEquals(fallbackCalls.at(-1)?.args, [
        "-R",
        CLEANUP_DOMAIN,
        "-f",
        join(Deno.env.get("HOME")!, ".ssh", "known_hosts"),
      ]);
      assert((await Deno.stat(storageDir)).isDirectory);
    } finally {
      await Deno.remove(storageDir, { recursive: true });
    }
  });
}

for (
  const scenario of [
    "running",
    "copying",
    "marked",
    "outside disk",
    "symlinked disk",
    "foreign metadata",
    "metadata unavailable",
  ] as const
) {
  Deno.test(`pending uvm-fork checkpoint survives restart: ${scenario}`, async () => {
    const root = await makeStorageFixture("otk-uvm-restart-");
    try {
      const storageDir = join(root, "forks");
      const forkDir = join(storageDir, CLEANUP_DOMAIN);
      const foreignDisk = join(root, "outside.qcow2");
      await Deno.writeTextFile(foreignDisk, "keep");
      const fake = createStatefulFakeLibvirt([], storageDir);
      const initial = createLibvirtLocalProvider({
        virsh(args) {
          // The old process cannot run rollback after it has stopped.
          if (args[2] === "destroy") {
            return Promise.reject(new Error("process stopped"));
          }
          return fake.handleVirsh(args);
        },
        async commandRunner(program, args, options) {
          if (program === "uvm-cleanup") return UVM_CLEANUP_REFUSAL;
          const result = await fake.handleCommand(program, args, options);
          if (program !== "uvm-fork") return result;
          const domain = fake.domains.get(CLEANUP_DOMAIN)!;
          await Deno.writeTextFile(join(forkDir, "domain.xml"), "<domain/>");
          domain.disks.length = 1;
          if (scenario === "copying") fake.domains.delete(CLEANUP_DOMAIN);
          if (scenario === "outside disk") {
            domain.disks.push({ target: "vdb", source: foreignDisk });
          }
          if (scenario === "symlinked disk") {
            const linkedDisk = join(forkDir, "linked.qcow2");
            await Deno.symlink(foreignDisk, linkedDisk);
            domain.disks.push({ target: "vdb", source: linkedDisk });
          }
          if (scenario === "foreign metadata") {
            domain.metadata = formatOtkManagedMetadata(
              CLEANUP_FORK.instanceID,
              "other-install",
            );
          }
          if (scenario === "marked") {
            domain.metadata = formatOtkManagedMetadata(
              CLEANUP_FORK.instanceID,
              CLEANUP_FORK.installID,
            );
            domain.disks.push({ target: "vdb", source: foreignDisk });
          }
          return { code: 1, stdout: "", stderr: "process stopped" };
        },
      });

      const saved: { ref: string; meta: Readonly<Record<string, unknown>> }[] =
        [];
      await assertRejects(
        () =>
          initial.pool.fork(forkCleanupPool(storageDir, "uvm-fork"), {
            ...CLEANUP_FORK,
            recordDestroyMeta(ref, meta) {
              // Round-trip the persisted record used by a fresh process.
              saved.push(JSON.parse(JSON.stringify({ ref, meta })));
            },
          }),
        Error,
        "process stopped",
      );
      assertEquals(saved.length, 1);
      const [{ ref, meta }] = saved;
      assertEquals(ref, `pending:${CLEANUP_DOMAIN}`);

      fake.virshCalls.length = 0;
      fake.commandCalls.length = 0;
      const restarted = createLibvirtLocalProvider({
        virsh(args) {
          if (scenario === "metadata unavailable" && args[2] === "metadata") {
            return Promise.resolve({
              code: 1,
              stdout: "",
              stderr: "virsh metadata query unavailable",
            });
          }
          return fake.handleVirsh(args);
        },
        commandRunner: fake.handleCommand,
      });
      if (!["running", "copying", "marked"].includes(scenario)) {
        const error = await assertRejects(
          () => restarted.pool.destroy(meta, ref),
          TargetError,
        );
        assertEquals([error.code, error.status], ["ownership_mismatch", 409]);
        assert(fake.domains.get(CLEANUP_DOMAIN)?.running);
        assert(!fake.virshCalls.some((args) => args[2] === "destroy"));
        assertEquals(await Deno.readTextFile(join(forkDir, "fork.json")), "{}");
        assertEquals(fake.commandCalls, []);
      } else {
        await assertRejects(
          () => restarted.pool.destroy(meta, "pending:otk-another-fork"),
          TargetError,
        );
        await assertRejects(
          () =>
            restarted.pool.destroy({ ...meta, instanceID: "wrong-fork" }, ref),
          TargetError,
        );
        assertEquals(fake.virshCalls, []);

        await restarted.pool.destroy(meta, ref);

        assert(!fake.domains.has(CLEANUP_DOMAIN));
        await assertRejects(() => Deno.stat(forkDir), Deno.errors.NotFound);
        assertEquals(
          fake.virshCalls.filter((args) =>
            args[2] === "destroy" || args[2] === "undefine"
          ).map((args) => args[2]),
          scenario === "copying" ? [] : ["destroy", "undefine"],
        );
        assertEquals(
          fake.commandCalls.map(({ program, args }) => [program, ...args]),
          [[
            "ssh-keygen",
            "-R",
            CLEANUP_DOMAIN,
            "-f",
            join(Deno.env.get("HOME")!, ".ssh", "known_hosts"),
          ]],
        );
        assert((await Deno.stat(storageDir)).isDirectory);
      }
      assertEquals(await Deno.readTextFile(foreignDisk), "keep");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("virt-clone checkpoints planned overlay paths before spawning virt-clone so restart cleans partial overlays", async () => {
  const storageDir = await makeStorageFixture("otk-virt-clone-checkpoint-");
  try {
    const fake = createStatefulFakeLibvirt([{
      name: "arch-base",
      uuid: "11111111-2222-3333-4444-000000000001",
      running: false,
      disks: [
        { target: "vda", source: "/var/lib/libvirt/images/arch-base.qcow2" },
        { target: "vdb", source: "/var/lib/libvirt/images/arch-data.qcow2" },
      ],
    }]);
    const expectedOverlays = [
      join(storageDir, CLEANUP_FORK.instanceID, "vda.qcow2"),
      join(storageDir, CLEANUP_FORK.instanceID, "vdb.qcow2"),
    ];
    const saved: { ref: string; meta: Readonly<Record<string, unknown>> }[] =
      [];
    let checkpointsBeforeSpawn:
      | { ref: string; meta: Readonly<Record<string, unknown>> }[]
      | undefined;

    const initial = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      async commandRunner(program, args, options) {
        if (program !== "virt-clone") {
          return await fake.handleCommand(program, args, options);
        }
        checkpointsBeforeSpawn = structuredClone(saved);
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--file" && args[i + 1]) {
            await Deno.writeTextFile(args[i + 1], "partial-clone-bytes");
          }
        }
        throw new Error("process stopped mid-virt-clone");
      },
      // Simulate process death so in-process rollback cannot delete partial overlays.
      removeOverlayFile() {
        return Promise.reject(new Error("process stopped"));
      },
    });

    await assertRejects(
      () =>
        initial.pool.fork(forkCleanupPool(storageDir, "virt-clone"), {
          ...CLEANUP_FORK,
          recordDestroyMeta(ref, meta) {
            saved.push(JSON.parse(JSON.stringify({ ref, meta })));
          },
        }),
      Error,
      "process stopped mid-virt-clone",
    );

    assert(checkpointsBeforeSpawn);
    assertEquals(checkpointsBeforeSpawn.length, 2);
    assertEquals(checkpointsBeforeSpawn[0].ref, `pending:${CLEANUP_DOMAIN}`);
    assertEquals(checkpointsBeforeSpawn[0].meta.pendingClone, true);
    assertEquals(checkpointsBeforeSpawn[0].meta.overlayPaths, []);
    assertEquals(checkpointsBeforeSpawn[1].ref, `pending:${CLEANUP_DOMAIN}`);
    assertEquals(checkpointsBeforeSpawn[1].meta.pendingClone, true);
    assertEquals(
      checkpointsBeforeSpawn[1].meta.overlayPaths,
      expectedOverlays,
    );
    assert(!fake.domains.has(CLEANUP_DOMAIN));

    for (const overlay of expectedOverlays) {
      assertEquals(await Deno.readTextFile(overlay), "partial-clone-bytes");
    }

    const restarted = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner: fake.handleCommand,
    });
    const latest = saved.at(-1)!;
    await restarted.pool.destroy(latest.meta, latest.ref);

    await assertRejects(
      () => Deno.stat(join(storageDir, CLEANUP_FORK.instanceID)),
      Deno.errors.NotFound,
    );
    assert((await Deno.stat(storageDir)).isDirectory);
  } finally {
    await Deno.remove(storageDir, { recursive: true });
  }
});

Deno.test("pending-clone destroy keeps domain definition until discovered disks are removed so retry cleans remaining disks", async () => {
  const root = await makeStorageFixture("otk-pending-retry-");
  try {
    const storageDir = join(root, "forks");
    const forkDir = join(storageDir, CLEANUP_DOMAIN);
    const extraDisk = join(forkDir, "custom.qcow2");
    const fake = createStatefulFakeLibvirt([], storageDir);
    const initial = createLibvirtLocalProvider({
      virsh(args) {
        if (args[2] === "destroy") {
          return Promise.reject(new Error("process stopped"));
        }
        return fake.handleVirsh(args);
      },
      async commandRunner(program, args, options) {
        if (program === "uvm-cleanup") return UVM_CLEANUP_REFUSAL;
        const result = await fake.handleCommand(program, args, options);
        if (program !== "uvm-fork") return result;
        await Deno.writeTextFile(extraDisk, "discovered extra disk");
        const domain = fake.domains.get(CLEANUP_DOMAIN)!;
        domain.disks.length = 1;
        domain.disks.push({ target: "vdc", source: extraDisk });
        return { code: 1, stdout: "", stderr: "process stopped" };
      },
    });

    const saved: { ref: string; meta: Readonly<Record<string, unknown>> }[] =
      [];
    await assertRejects(
      () =>
        initial.pool.fork(forkCleanupPool(storageDir, "uvm-fork"), {
          ...CLEANUP_FORK,
          recordDestroyMeta(ref, meta) {
            saved.push(JSON.parse(JSON.stringify({ ref, meta })));
          },
        }),
      Error,
      "process stopped",
    );
    assertEquals(saved.length, 1);
    const [{ ref, meta }] = saved;

    fake.virshCalls.length = 0;
    let failExtraDisk = true;
    const restarted = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner: fake.handleCommand,
      async removeOverlayFile(dir, filePath) {
        if (failExtraDisk && filePath === extraDisk) {
          throw new Error("transient EBUSY removing extra disk");
        }
        await defaultRemoveLocalOverlayFile(dir, filePath);
      },
    });

    await assertRejects(
      () => restarted.pool.destroy(meta, ref),
      Error,
      "transient EBUSY removing extra disk",
    );

    // Domain was stopped so disks are quiescent, but NOT undefined yet.
    const surviving = fake.domains.get(CLEANUP_DOMAIN);
    assert(surviving !== undefined);
    assertEquals(surviving.running, false);
    assert(!fake.virshCalls.some((args) => args[2] === "undefine"));
    assertEquals(await Deno.readTextFile(extraDisk), "discovered extra disk");

    // Retry discovers and deletes the remaining extra disk, then undefines cleanly.
    failExtraDisk = false;
    await restarted.pool.destroy(meta, ref);

    assert(!fake.domains.has(CLEANUP_DOMAIN));
    await assertRejects(() => Deno.stat(extraDisk), Deno.errors.NotFound);
    await assertRejects(() => Deno.stat(forkDir), Deno.errors.NotFound);
    assert(fake.virshCalls.some((args) => args[2] === "undefine"));
    assert((await Deno.stat(storageDir)).isDirectory);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ensureLocalUvmEvidence writes schema-1 ark-user-vms manifest with SHA-256 receipt", async () => {
  const root = await Deno.makeTempDir({ prefix: "otk-uvm-evid-test-" });
  const home = join(root, "home");
  const stateDir = join(root, "state");
  try {
    await ensureLocalUvmEvidence({
      home,
      stateDir,
      domain: "otk-f-evid00000001",
      uuid: "11111111-2222-3333-4444-555555555555",
      instanceID: "f-evid00000001",
      installID: "install-ark",
    });
    const manifestPath = join(
      home,
      ".local",
      "share",
      "ark-user-vms",
      "evidence",
      "otk-f-evid00000001.json",
    );
    const manifest = JSON.parse(await Deno.readTextFile(manifestPath)) as {
      schema: number;
      uuid: string;
      files: Record<string, string>;
      project_logout_complete: boolean;
    };
    assertEquals(manifest.schema, 1);
    assertEquals(manifest.uuid, "11111111-2222-3333-4444-555555555555");
    assertEquals(manifest.project_logout_complete, true);
    const entries = Object.entries(manifest.files);
    assertEquals(entries.length, 1);
    const [receiptPath, expectedHash] = entries[0];
    const receiptBytes = await Deno.readFile(receiptPath);
    const digest = await crypto.subtle.digest("SHA-256", receiptBytes);
    const actualHash = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    assertEquals(expectedHash, actualHash);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("virshUndefineDomain retries with --nvram on UEFI NVRAM/varstore error without --remove-all-storage", async () => {
  assertEquals(
    isUndefineNvramError(
      "error: Requested operation is not valid: Cannot undefine domain with NVRAM/varstore",
    ),
    true,
  );
  assertEquals(isUndefineNvramError("error: Domain not found"), false);

  const calls: string[][] = [];
  const runner = (args: readonly string[]) => {
    calls.push([...args]);
    if (!args.includes("--nvram")) {
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr:
          "error: Requested operation is not valid: Cannot undefine domain with NVRAM/varstore\n",
      });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };

  await virshUndefineDomain(runner, "qemu:///session", "otk-f-uefi00000001");
  assertEquals(calls.length, 2);
  assertEquals(calls[0], [
    "-c",
    "qemu:///session",
    "undefine",
    "--",
    "otk-f-uefi00000001",
  ]);
  assertEquals(calls[1], [
    "-c",
    "qemu:///session",
    "undefine",
    "--nvram",
    "--",
    "otk-f-uefi00000001",
  ]);
  for (const call of calls) {
    assertEquals(call.includes("--remove-all-storage"), false);
  }
});

Deno.test("2.392: isOtkCloneDomainName, libvirtPoolScanScopeKey, mapWithConcurrency, and listManaged skip unmanaged domains", async () => {
  assertEquals(isOtkCloneDomainName("otk-f-0123456789ab"), true);
  assertEquals(isOtkCloneDomainName("otk-custom"), true);
  assertEquals(isOtkCloneDomainName("arch-niri"), false);
  assertEquals(isOtkCloneDomainName("unmanaged-user-vm"), false);

  const baseConfig = {
    uri: "qemu:///session",
    baseDomain: "base-a",
    cloneStrategy: "uvm-fork",
    storageDir: "/home/user/vms/forks",
    maxInstances: 4,
    maxTtlHours: 24,
    sshUser: "tester",
    workspace: "/home/tester/work",
  };
  const poolA: TargetRecord = {
    id: "pool-a",
    label: "Pool A",
    provider: "libvirt-local",
    mode: "pool",
    config: baseConfig,
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const poolB: TargetRecord = {
    ...poolA,
    id: "pool-b",
    label: "Pool B",
    config: { ...baseConfig, baseDomain: "base-b" },
  };
  const poolOtherStorage: TargetRecord = {
    ...poolA,
    id: "pool-c",
    config: { ...baseConfig, storageDir: "/home/user/vms/other-forks" },
  };
  const poolRemote: TargetRecord = {
    ...poolA,
    id: "pool-remote",
    config: {
      ...baseConfig,
      hypervisorHost: "ark.home",
      hypervisorSshUser: "hv-op",
      hypervisorSshKeyPath: "/home/user/.ssh/hv_ed25519",
    },
  };

  // Pools on the same hypervisor + URI + storageDir + cloneStrategy share a scope key.
  assertEquals(libvirtPoolScanScopeKey(poolA), libvirtPoolScanScopeKey(poolB));
  assert(
    libvirtPoolScanScopeKey(poolA) !==
      libvirtPoolScanScopeKey(poolOtherStorage),
  );
  assert(
    libvirtPoolScanScopeKey(poolA) !== libvirtPoolScanScopeKey(poolRemote),
  );

  // Remote pools with different hypervisorKnownHosts must NOT share a scan scope key,
  // while pools with identical (or normalized-equivalent) known-hosts files still coalesce.
  const poolRemoteKhA: TargetRecord = {
    ...poolRemote,
    id: "pool-remote-kh-a",
    config: {
      ...poolRemote.config,
      hypervisorKnownHosts: "/home/user/.ssh/known_hosts_a",
    },
  };
  const poolRemoteKhANorm: TargetRecord = {
    ...poolRemote,
    id: "pool-remote-kh-a-norm",
    config: {
      ...poolRemote.config,
      baseDomain: "base-b",
      hypervisorKnownHosts: "/home/user/.ssh//known_hosts_a",
    },
  };
  const poolRemoteKhB: TargetRecord = {
    ...poolRemote,
    id: "pool-remote-kh-b",
    config: {
      ...poolRemote.config,
      hypervisorKnownHosts: "/home/user/.ssh/known_hosts_b",
    },
  };
  assertEquals(
    libvirtPoolScanScopeKey(poolRemoteKhA),
    libvirtPoolScanScopeKey(poolRemoteKhANorm),
  );
  assert(
    libvirtPoolScanScopeKey(poolRemoteKhA) !==
      libvirtPoolScanScopeKey(poolRemoteKhB),
  );
  assert(
    libvirtPoolScanScopeKey(poolRemoteKhA) !==
      libvirtPoolScanScopeKey(poolRemote),
  );

  // mapWithConcurrency bounds active work and preserves input ordering.
  let active = 0;
  let peak = 0;
  const mapped = await mapWithConcurrency(
    [1, 2, 3, 4, 5, 6],
    2,
    async (value) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return value * 10;
    },
  );
  assertEquals(mapped, [10, 20, 30, 40, 50, 60]);
  assertEquals(peak, 2);

  // listManaged never probes `virsh metadata` on non-`otk-` domains.
  const metadataProbed: string[] = [];
  const provider = createLibvirtLocalProvider({
    virsh: (args) => {
      const subcmd = args[2];
      if (subcmd === "list") {
        return Promise.resolve({
          code: 0,
          stdout: [
            "arch-niri",
            "globnotes-devbase",
            "melofon-test",
            "otk-f-111111111111",
            "otk-f-222222222222",
          ].join("\n") + "\n",
          stderr: "",
        });
      }
      if (subcmd === "metadata") {
        const domain = args[args.indexOf("--domain") + 1];
        metadataProbed.push(domain);
        if (domain === "otk-f-111111111111") {
          return Promise.resolve({
            code: 0,
            stdout: formatOtkManagedMetadata(
              "f-111111111111",
              "install-alpha",
            ),
            stderr: "",
          });
        }
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "metadata not found",
        });
      }
      if (subcmd === "domuuid") {
        return Promise.resolve({
          code: 0,
          stdout: "11111111-1111-1111-1111-111111111111\n",
          stderr: "",
        });
      }
      if (subcmd === "domblklist") {
        return Promise.resolve({
          code: 0,
          stdout:
            " Type Device Target Source\n----\n file disk vda /home/user/vms/forks/otk-f-111111111111/vda.qcow2\n",
          stderr: "",
        });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
    },
  });

  assertEquals(
    provider.pool.listManagedScopeKey?.(poolA),
    provider.pool.listManagedScopeKey?.(poolB),
  );
  const managed = await provider.pool.listManaged!(poolA, "install-alpha");
  assertEquals(managed.map((m) => m.instanceID), ["f-111111111111"]);
  assertEquals(
    metadataProbed.some((d) => !d.startsWith("otk-")),
    false,
    `Expected no virsh metadata probes for unmanaged domains, got: ${
      metadataProbed.join(", ")
    }`,
  );
  assertEquals(metadataProbed.includes("otk-f-111111111111"), true);
  assertEquals(metadataProbed.includes("otk-f-222222222222"), true);
});

Deno.test("2.392: mapWithConcurrency joins active workers before propagating error and stops claiming new items", async () => {
  const startedItems: number[] = [];
  const item2Started = Promise.withResolvers<void>();
  const releaseItem2 = Promise.withResolvers<void>();
  let item2Settled = false;
  let mapRejected = false;
  let mapError: unknown;
  const failingMap = mapWithConcurrency(
    [1, 2, 3],
    2,
    async (item) => {
      startedItems.push(item);
      if (item === 1) {
        await item2Started.promise;
        throw new Error("worker-1-failed");
      }
      if (item === 2) {
        item2Started.resolve();
        await releaseItem2.promise;
        item2Settled = true;
        return item * 10;
      }
      return item * 10;
    },
  ).then(
    () => {},
    (error) => {
      mapRejected = true;
      mapError = error;
    },
  );
  try {
    await item2Started.promise;
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assertEquals(mapRejected, false);
    assertEquals(item2Settled, false);
    releaseItem2.resolve();
    await failingMap;
    assertEquals(mapRejected, true);
    assert(mapError instanceof Error && mapError.message === "worker-1-failed");
    assertEquals(item2Settled, true);
    assertEquals(startedItems, [1, 2]);
  } finally {
    releaseItem2.resolve();
  }
});

Deno.test("2.410: undefine error classifiers, flag selection, and arg builder handle libvirt metadata guards", () => {
  assertEquals(
    isUndefineSnapshotsError(
      "error: Failed to undefine domain 'otk-f-7eb92f744a69'\nerror: Requested operation is not valid: cannot delete inactive domain with 1 snapshots",
    ),
    true,
  );
  assertEquals(
    isUndefineSnapshotsError(
      "error: Refusing to undefine while 2 snapshots exist",
    ),
    true,
  );
  assertEquals(
    isUndefineSnapshotsError(
      "error: failed to get domain 'otk-snapshot-vm'",
    ),
    false,
  );

  assertEquals(
    isUndefineCheckpointsError(
      "error: Requested operation is not valid: cannot delete inactive domain with 2 checkpoints",
    ),
    true,
  );
  assertEquals(
    isUndefineCheckpointsError(
      "error: failed to get domain 'otk-checkpoint-vm'",
    ),
    false,
  );

  assertEquals(
    isUndefineManagedSaveError(
      "error: Requested operation is not valid: Refusing to undefine while domain managed save image exists",
    ),
    true,
  );
  assertEquals(
    isUndefineManagedSaveError("error: Domain not found"),
    false,
  );

  assertEquals(
    undefineRetryFlagsForError(
      "Failed to undefine domain 'otk-f-7eb92f744a69': cannot delete inactive domain with 1 snapshots",
    ),
    ["--snapshots-metadata"],
  );
  assertEquals(
    undefineRetryFlagsForError(
      "error: Requested operation is not valid: Cannot undefine domain with NVRAM/varstore",
    ),
    ["--nvram"],
  );
  assertEquals(
    undefineRetryFlagsForError(
      "error: Failed to connect socket to '/run/libvirt/virtqemud-sock'",
    ),
    [],
  );

  assertEquals(buildVirshUndefineArgs("otk-f-plain"), [
    "undefine",
    "--",
    "otk-f-plain",
  ]);
  assertEquals(
    buildVirshUndefineArgs("otk-f-snap", [
      "--snapshots-metadata",
      "--nvram",
      "--snapshots-metadata",
    ]),
    ["undefine", "--snapshots-metadata", "--nvram", "--", "otk-f-snap"],
  );
});

Deno.test("2.410: virshUndefineDomain accumulates metadata/state flags across retries and stops cleanly on persistent failure", async () => {
  // 1. Plain domain (0 snapshots, no NVRAM) undefines in one call with no extra flags.
  const plainCalls: string[][] = [];
  await virshUndefineDomain(
    (args) => {
      plainCalls.push([...args]);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    "qemu:///session",
    "otk-f-plain0000001",
  );
  assertEquals(plainCalls, [
    ["-c", "qemu:///session", "undefine", "--", "otk-f-plain0000001"],
  ]);

  // 2. Domain with managed-save + snapshots + checkpoints + NVRAM accumulates all flags cleanly.
  const combinedCalls: string[][] = [];
  await virshUndefineDomain(
    (args) => {
      combinedCalls.push([...args]);
      if (!args.includes("--managed-save")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "error: Requested operation is not valid: Refusing to undefine while domain managed save image exists\n",
        });
      }
      if (!args.includes("--snapshots-metadata")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "error: Requested operation is not valid: cannot delete inactive domain with 1 snapshots\n",
        });
      }
      if (!args.includes("--checkpoints-metadata")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "error: Requested operation is not valid: cannot delete inactive domain with 2 checkpoints\n",
        });
      }
      if (!args.includes("--nvram")) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "error: Requested operation is not valid: Cannot undefine domain with NVRAM/varstore\n",
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    "qemu:///session",
    "otk-f-7eb92f744a69",
  );
  assertEquals(combinedCalls, [
    ["-c", "qemu:///session", "undefine", "--", "otk-f-7eb92f744a69"],
    [
      "-c",
      "qemu:///session",
      "undefine",
      "--managed-save",
      "--",
      "otk-f-7eb92f744a69",
    ],
    [
      "-c",
      "qemu:///session",
      "undefine",
      "--managed-save",
      "--snapshots-metadata",
      "--",
      "otk-f-7eb92f744a69",
    ],
    [
      "-c",
      "qemu:///session",
      "undefine",
      "--managed-save",
      "--snapshots-metadata",
      "--checkpoints-metadata",
      "--",
      "otk-f-7eb92f744a69",
    ],
    [
      "-c",
      "qemu:///session",
      "undefine",
      "--managed-save",
      "--snapshots-metadata",
      "--checkpoints-metadata",
      "--nvram",
      "--",
      "otk-f-7eb92f744a69",
    ],
  ]);
  for (const call of combinedCalls) {
    assertEquals(call.includes("--remove-all-storage"), false);
  }

  // 3. Domain vanishing mid-retry resolves cleanly as already undefined.
  let vanishedAttempts = 0;
  await virshUndefineDomain(
    () => {
      vanishedAttempts++;
      if (vanishedAttempts === 1) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "cannot delete inactive domain with 1 snapshots\n",
        });
      }
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr: "error: failed to get domain 'otk-f-vanished'\n",
      });
    },
    "qemu:///session",
    "otk-f-vanished",
  );
  assertEquals(vanishedAttempts, 2);

  // 4. Persistent failure even after adding the required flag throws instead of looping.
  let stuckAttempts = 0;
  await assertRejects(
    () =>
      virshUndefineDomain(
        () => {
          stuckAttempts++;
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr:
              "error: Requested operation is not valid: cannot delete inactive domain with 1 snapshots\n",
          });
        },
        "qemu:///session",
        "otk-f-stuck",
      ),
    Error,
    "cannot delete inactive domain with 1 snapshots",
  );
  assertEquals(stuckAttempts, 2);
});

Deno.test("2.410: uvm-fork destroy cleans up inactive OTK clone with snapshots and UEFI NVRAM", async () => {
  const storageDir = await makeStorageFixture("otk-uvm-snap-");
  try {
    const fake = createStatefulFakeLibvirt([], storageDir);
    const provider = createLibvirtLocalProvider({
      virsh: fake.handleVirsh,
      commandRunner(program, args, options) {
        // Real uvm-cleanup refuses forks that carry snapshots.
        if (program === "uvm-cleanup") {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "Fork snapshot/checkpoint references block cleanup\n",
          });
        }
        return fake.handleCommand(program, args, options);
      },
    });
    const forked = await provider.pool.fork(
      forkCleanupPool(storageDir, "uvm-fork"),
      CLEANUP_FORK,
    );
    const dom = fake.domains.get(CLEANUP_DOMAIN)!;
    dom.running = false;
    dom.snapshots = 1;
    dom.nvram = true;
    fake.virshCalls.length = 0;

    await provider.pool.destroy(forked.destroyMeta, forked.externalRef);

    assertEquals(fake.domains.has(CLEANUP_DOMAIN), false);
    await assertRejects(
      () => Deno.stat(join(storageDir, CLEANUP_DOMAIN)),
      Deno.errors.NotFound,
    );
    const undefineCalls = fake.virshCalls.filter((args) =>
      args[2] === "undefine"
    );
    assertEquals(undefineCalls, [
      ["-c", "qemu:///session", "undefine", "--", CLEANUP_DOMAIN],
      [
        "-c",
        "qemu:///session",
        "undefine",
        "--snapshots-metadata",
        "--",
        CLEANUP_DOMAIN,
      ],
      [
        "-c",
        "qemu:///session",
        "undefine",
        "--snapshots-metadata",
        "--nvram",
        "--",
        CLEANUP_DOMAIN,
      ],
    ]);
  } finally {
    await Deno.remove(storageDir, { recursive: true });
  }
});
