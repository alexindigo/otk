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
  createLibvirtLocalProvider,
  ensureLocalUvmEvidence,
  formatOtkManagedMetadata,
  isPathStrictlyInsideDir,
  isUndefineNvramError,
  parseOtkManagedMetadata,
  parseUvmForkResult,
  runHypervisorCommandOverSsh,
  type SshProcess,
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
      if (!domains.has(name)) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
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

    const forked = await provider.pool.fork(pool, {
      instanceID: "f-uvm000000001",
      installID: "install-ark",
      ttlExpiresAt: Date.now() + 3_600_000,
    });
    assertEquals(forked.config.host, "192.168.122.99");
    assertEquals(forked.destroyMeta.cloneStrategy, "uvm-fork");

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
