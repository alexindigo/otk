// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import {
  TargetError,
  TargetForkCleanupError,
  type TargetRecord,
} from "@otk/target-contract";
import {
  decodeRemotePosixScript,
  type KnownHostsLease,
  KnownHostsStore,
} from "@otk/target-ssh-core";
import {
  assertPathStrictlyInsideDir,
  createLibvirtLocalProvider,
  defaultLocalCommandRunner,
  formatOtkManagedMetadata,
  isPathStrictlyInsideDir,
  parseDomblklistOutput,
  parseOtkManagedMetadata,
  runHypervisorCommandOverSsh,
  type SshProcess,
  validateLibvirtPoolConfig,
  validateLibvirtTargetConfig,
  validateStorageDir,
  type VirshOutput,
} from "../mod.ts";
import {
  virshDomblklist,
  virshSetOtkMetadata,
  virshUndefineDomain,
} from "../virsh.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const fixtureUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const fixtureInstance = "f-review000001";
const fixtureInstall = "install-review";
const hv = {
  hypervisorHost: "ark.home",
  hypervisorSshUser: "hv-op",
  hypervisorSshKeyPath: "/home/tester/hv-key",
};

const ok = { code: 0, stdout: "", stderr: "" };
const notFound = {
  code: 1,
  stdout: "",
  stderr: "error: failed to get domain",
};
const transportError = { code: 255, stdout: "", stderr: "connection lost" };

function poolFixtureDir(tempDir = Deno.env.get("TMPDIR")): string {
  try {
    return validateStorageDir(tempDir ?? Deno.cwd());
  } catch {
    return Deno.cwd();
  }
}

Deno.test("libvirt pool fixture falls back to a disk-backed checkout for /tmp", () => {
  assertEquals(poolFixtureDir("/tmp"), Deno.cwd());
  assertEquals(poolFixtureDir("/tmp/work"), Deno.cwd());
  assertEquals(poolFixtureDir("/srv/work"), "/srv/work");
});

function targetRecord(
  config: Readonly<Record<string, unknown>>,
  mode: "static" | "pool" = "static",
): TargetRecord {
  return {
    id: fixtureInstance,
    label: "Review fixture",
    provider: "libvirt-local",
    mode,
    config: { workspace: "/home/tester/work", ...config },
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function fakeLease(release: () => void): KnownHostsLease {
  return {
    hostKeyPolicy: "accept-new",
    tryCommitEarly: () => Promise.resolve(false),
    commit: () => Promise.resolve(),
    release,
  };
}

Deno.test("hypervisor SSH releases a first-contact lease after spawn throws", async () => {
  let released = false;
  class Store extends KnownHostsStore {
    override acquire(): Promise<KnownHostsLease> {
      return Promise.resolve(fakeLease(() => released = true));
    }
  }
  await assertRejects(
    () =>
      runHypervisorCommandOverSsh(
        () => {
          throw new Error("spawn failed");
        },
        hv,
        "virsh",
        [],
        { knownHostsStore: new Store(Deno.cwd()) },
      ),
    Error,
    "spawn failed",
  );
  assert(released);
});

Deno.test("hypervisor SSH does not spawn when cancelled during lease acquisition", async () => {
  const cancellation = new AbortController();
  let released = false;
  let spawned = false;
  class Store extends KnownHostsStore {
    override async acquire(): Promise<KnownHostsLease> {
      await Promise.resolve();
      cancellation.abort();
      return fakeLease(() => released = true);
    }
  }
  await assertRejects(
    () =>
      runHypervisorCommandOverSsh(
        () => {
          spawned = true;
          throw new Error("command spawned after cancellation");
        },
        hv,
        "virsh",
        [],
        {
          knownHostsStore: new Store(Deno.cwd()),
          signal: cancellation.signal,
        },
      ),
    DOMException,
    "aborted",
  );
  assert(!spawned);
  assert(released);
});

Deno.test("virsh supplies the ownership namespace prefix exactly once", async () => {
  await virshSetOtkMetadata(
    (args) => {
      assert(pairPresent(args, "--key", "otk"));
      assert(pairPresent(
        args,
        "--set",
        '<managed instance="f-review000001" install="install-review"/>',
      ));
      return Promise.resolve(ok);
    },
    "qemu:///session",
    fixtureUuid,
    fixtureInstance,
    fixtureInstall,
  );
});

Deno.test("block inventory preserves whitespace in the final source field", () => {
  assertEquals(
    parseDomblklistOutput(
      " Type Device Target Source\n----\n" +
        " file   disk    vda      /srv/pool/a  b.qcow2 \n" +
        " file   cdrom   sda      -\n",
    ),
    [{
      type: "file",
      device: "disk",
      target: "vda",
      source: "/srv/pool/a  b.qcow2 ",
    }],
  );
});

Deno.test("virsh distinguishes inventory failure from a successful empty inventory", async () => {
  await assertRejects(
    () =>
      virshDomblklist(
        () => Promise.resolve(transportError),
        "qemu:///session",
        fixtureUuid,
      ),
    Error,
    "connection lost",
  );
  assertEquals(
    await virshDomblklist(
      () => Promise.resolve(ok),
      "qemu:///session",
      fixtureUuid,
    ),
    [],
  );
});

Deno.test("virsh undefines while keeping NVRAM and storage", async () => {
  await virshUndefineDomain(
    (args) => {
      assertEquals(args.slice(2), [
        "undefine",
        "--keep-nvram",
        "--",
        fixtureUuid,
      ]);
      return Promise.resolve(ok);
    },
    "qemu:///session",
    fixtureUuid,
  );
});

Deno.test("recovery records only instance-owned disks", async () => {
  const domain = `otk-${fixtureInstance}`;
  const overlay = `/srv/pool/${fixtureInstance}/vda.qcow2`;
  const provider = createLibvirtLocalProvider({
    virsh(args) {
      const stdout = {
        list: domain,
        domuuid: fixtureUuid,
        metadata: formatOtkManagedMetadata(fixtureInstance, fixtureInstall),
        domblklist: `file disk vda ${overlay}\nfile disk vdb /srv/pool/shared`,
      }[args[2]] ?? "";
      return Promise.resolve({ ...ok, stdout });
    },
  });
  const records = await provider.pool.listManaged!(
    targetRecord({ storageDir: "/srv/pool", baseDomain: "base" }, "pool"),
    fixtureInstall,
  );
  assertEquals(records.map((record) => record.destroyMeta.overlayPaths), [[
    overlay,
  ]]);
});

Deno.test("managed domain inventory failure is retryable instead of recording no overlays", async () => {
  const provider = createLibvirtLocalProvider({
    virsh(args) {
      switch (args[2]) {
        case "list":
          return Promise.resolve({ ...ok, stdout: `otk-${fixtureInstance}` });
        case "domuuid":
          return Promise.resolve({ ...ok, stdout: fixtureUuid });
        case "metadata":
          return Promise.resolve({
            ...ok,
            stdout: formatOtkManagedMetadata(fixtureInstance, fixtureInstall),
          });
        default:
          return Promise.resolve(transportError);
      }
    },
  });
  await assertRejects(
    () =>
      provider.pool.listManaged!(
        targetRecord({ storageDir: "/srv/pool", baseDomain: "base" }, "pool"),
        fixtureInstall,
      ),
    Error,
    "connection lost",
  );
});

Deno.test("uvm-fork leaves marked domains recoverable when disk inventory fails", async () => {
  let marked = false;
  let inventoryAvailable = false;
  const overlay = `/srv/pool/${fixtureInstance}/virtio disk.qcow2`;
  const commands: string[] = [];
  const provider = createLibvirtLocalProvider({
    commandRunner(program) {
      assertEquals(program, "uvm-fork");
      return Promise.resolve({
        ...ok,
        stdout: JSON.stringify({ disks: [overlay, "/srv/pool/shared.img"] }),
      });
    },
    virsh(args) {
      commands.push(args[2]);
      switch (args[2]) {
        case "list":
          return Promise.resolve({ ...ok, stdout: `otk-${fixtureInstance}` });
        case "domuuid":
          return Promise.resolve({ ...ok, stdout: fixtureUuid });
        case "domblklist":
          return Promise.resolve(
            inventoryAvailable
              ? { ...ok, stdout: `file disk vda ${overlay}` }
              : transportError,
          );
        case "metadata":
          if (args.includes("--set")) marked = true;
          return Promise.resolve({
            ...ok,
            stdout: marked
              ? formatOtkManagedMetadata(fixtureInstance, fixtureInstall)
              : "",
          });
        default:
          throw new Error(`unexpected command: ${args[2]}`);
      }
    },
  });
  const pool = targetRecord({
    storageDir: "/srv/pool",
    baseDomain: "/srv/base",
    cloneStrategy: "uvm-fork",
  }, "pool");
  await assertRejects(
    () =>
      provider.pool.fork(pool, {
        instanceID: fixtureInstance,
        installID: fixtureInstall,
        ttlExpiresAt: 1,
      }),
    Error,
    "connection lost",
  );
  assertEquals(commands, ["domuuid", "metadata", "domblklist"]);
  inventoryAvailable = true;
  const [managed] = await provider.pool.listManaged!(pool, fixtureInstall);
  assertEquals(managed.destroyMeta.overlayPaths, [overlay]);
});

Deno.test("pinned runtime operations stop after missing or failed UUID lookup", async () => {
  const target = targetRecord({
    domain: "pinned",
    domainUuid: fixtureUuid,
  });
  for (const lookup of [ok, transportError, notFound, new Error("offline")]) {
    const calls: string[] = [];
    const provider = createLibvirtLocalProvider({
      virsh(args) {
        calls.push(args[2]);
        if (lookup instanceof Error) return Promise.reject(lookup);
        return Promise.resolve(lookup);
      },
    });
    const error = await assertRejects(() => provider.stop(target));
    assert(error instanceof TargetError);
    assertEquals(error.code, "uuid_lookup_failed");
    assertEquals(calls, ["domuuid"]);
    assertEquals(
      (await provider.validateConfig(target.config)).domainUuid,
      fixtureUuid,
    );
  }

  const aborted = new DOMException("test cancelled", "AbortError");
  const provider = createLibvirtLocalProvider({
    virsh: () => Promise.reject(aborted),
  });
  assertEquals(await assertRejects(() => provider.status(target)), aborted);
});

Deno.test("fork SSH uses a new lease address with the existing host-key name", async () => {
  const root = await Deno.makeTempDir();
  try {
    const store = new KnownHostsStore(root);
    const currentAddress = "192.168.122.22";
    const oldAddress = "192.168.122.11";
    const oldHostKeyName = `[${oldAddress}]:2222`;
    const calls: string[][] = [];
    const provider = createLibvirtLocalProvider({
      knownHostsStore: store,
      virsh(args) {
        const stdout = args[2] === "domuuid"
          ? fixtureUuid
          : `ipv4 ${currentAddress}/24`;
        return Promise.resolve({ ...ok, stdout });
      },
      ssh(args) {
        calls.push([...args]);
        const nonce = extractNonce(decodeRemotePosixScript(args.at(-1)!)!);
        return {
          stdin: new WritableStream(),
          stdout: new ReadableStream({ start: (out) => out.close() }),
          stderr: new ReadableStream({
            start(out) {
              out.enqueue(enc.encode(`\nOTK-EXIT:${nonce}:0:\n`));
              out.close();
            },
          }),
          status: Promise.resolve({ code: 0 }),
          kill() {},
        };
      },
    });
    const target = targetRecord({
      domain: `otk-${fixtureInstance}`,
      domainUuid: fixtureUuid,
      port: 2222,
    });
    for await (const event of provider.exec(target, { argv: ["true"] })) {
      assertEquals(event, { t: "exit", code: 0 });
    }
    assert(calls[0].includes(`HostKeyAlias=otk-libvirt-${fixtureUuid}`));
    await store.pin(target.id, `${oldHostKeyName} ssh-ed25519 fixture-key\n`);
    for (
      const config of [target.config, { ...target.config, host: oldAddress }]
    ) {
      for await (
        const event of provider.exec({ ...target, config }, { argv: ["true"] })
      ) {
        assertEquals(event, { t: "exit", code: 0 });
      }
      assert(calls.at(-1)!.includes(currentAddress));
      assert(calls.at(-1)!.includes(`HostKeyAlias=${oldHostKeyName}`));
      assert(calls.at(-1)!.includes("StrictHostKeyChecking=yes"));
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("destroy pins ownership and mutations to the verified UUID and keeps NVRAM", async () => {
  const domain = `otk-${fixtureInstance}`;
  const removed: string[] = [];
  const overlay = `/srv/pool/${fixtureInstance}/vda.qcow2`;
  const calls: string[] = [];
  let defined = true;
  const provider = createLibvirtLocalProvider({
    virsh(args) {
      const command = args[2];
      calls.push(command);
      if (command === "domuuid") {
        return Promise.resolve({ ...ok, stdout: fixtureUuid });
      }
      if (command === "list") {
        assert(args.includes("--uuid"));
        return Promise.resolve({ ...ok, stdout: defined ? fixtureUuid : "" });
      }
      assert(args.includes(fixtureUuid), `${command} must use verified UUID`);
      if (command === "metadata") {
        return Promise.resolve({
          ...ok,
          stdout: formatOtkManagedMetadata(fixtureInstance, fixtureInstall),
        });
      }
      if (command === "domstate") {
        return Promise.resolve({ ...ok, stdout: "running" });
      }
      if (command === "undefine") {
        assert(args.includes("--keep-nvram"));
        assert(!args.includes("--remove-all-storage"));
        // The verified domain disappeared in the meantime.
        defined = false;
        return Promise.resolve(notFound);
      }
      return Promise.resolve(ok);
    },
    removeOverlayFile(_dir, file) {
      removed.push(file);
      return Promise.resolve();
    },
  });
  await provider.pool.destroy({
    uri: "qemu:///session",
    domain,
    uuid: fixtureUuid,
    instanceID: fixtureInstance,
    installID: fixtureInstall,
    storageDir: "/srv/pool",
    overlayPaths: [overlay],
  }, fixtureUuid);
  assertEquals(calls, [
    "domuuid",
    "list",
    "metadata",
    "destroy",
    "undefine",
    "list",
  ]);
  assertEquals(removed, [overlay]);
});

Deno.test("virt-clone rollback cleans partial creation and retains evidence if undefine fails", async () => {
  const pool = targetRecord({
    storageDir: "/srv/pool",
    baseDomain: "base",
    cloneStrategy: "virt-clone",
  }, "pool");
  const overlay = `/srv/pool/${fixtureInstance}/vda.qcow2`;
  for (const outcome of ["defined", "disk-only", "retry"] as const) {
    let failRemoval = outcome === "retry";
    let uuid: string | undefined;
    let defined = false;
    let diskCreated = false;
    const provider = createLibvirtLocalProvider({
      virsh(args) {
        if (args[2] === "domblklist") {
          return Promise.resolve({ ...ok, stdout: "file disk vda /srv/base" });
        }
        if (args[2] === "domuuid") {
          return Promise.resolve(
            defined && uuid ? { ...ok, stdout: uuid } : notFound,
          );
        }
        if (args[2] === "list") {
          return Promise.resolve({ ...ok, stdout: defined ? uuid! : "" });
        }
        if (args[2] === "undefine") {
          assert(uuid && args.includes(uuid));
          if (failRemoval) return Promise.resolve(transportError);
          defined = false;
        }
        return Promise.resolve(ok);
      },
      commandRunner(program, args) {
        if (program !== "virt-clone" && !args.includes("virt-clone")) {
          return Promise.resolve(ok);
        }
        uuid = args[args.indexOf("--uuid") + 1];
        defined = outcome !== "disk-only";
        diskCreated = true;
        return Promise.resolve(transportError);
      },
      removeOverlayFile(_dir, file) {
        assert(!defined, "cannot delete the disk of a still-defined domain");
        assertEquals(file, overlay);
        diskCreated = false;
        return Promise.resolve();
      },
    });
    const error = await assertRejects(() =>
      provider.pool.fork(pool, {
        instanceID: fixtureInstance,
        installID: fixtureInstall,
        ttlExpiresAt: 1,
      })
    );
    assertEquals(defined, failRemoval);
    assertEquals(diskCreated, failRemoval);
    if (failRemoval) {
      assert(error instanceof TargetForkCleanupError);
      assertEquals(error.cleanup.externalRef, uuid);
      assertEquals(error.cleanup.destroyMeta.overlayPaths, [overlay]);
      failRemoval = false;
      await provider.pool.destroy(
        error.cleanup.destroyMeta,
        error.cleanup.externalRef,
      );
      assert(!defined);
      assert(!diskCreated);
    }
  }
});

Deno.test("failed fork rollback preserves disks when the domain remains defined", async () => {
  let defined = false;
  let domainUuid = fixtureUuid;
  let cleanupAttempts = 0;
  const provider = createLibvirtLocalProvider({
    virsh(args) {
      switch (args[2]) {
        case "domblklist":
          return Promise.resolve({ ...ok, stdout: "file disk vda /srv/base" });
        case "domuuid":
          return Promise.resolve(
            defined ? { ...ok, stdout: domainUuid } : notFound,
          );
        case "list":
          return Promise.resolve({ ...ok, stdout: defined ? domainUuid : "" });
        case "metadata":
        case "undefine":
          return Promise.resolve(transportError);
        default:
          return Promise.resolve(ok);
      }
    },
    commandRunner(program, args) {
      if (program === "virt-clone" || args.includes("virt-clone")) {
        const uuidIndex = args.indexOf("--uuid");
        if (uuidIndex >= 0) domainUuid = args[uuidIndex + 1];
        defined = true;
      }
      return Promise.resolve(ok);
    },
    removeOverlayFile() {
      cleanupAttempts++;
      return Promise.resolve();
    },
  });
  const error = await assertRejects(() =>
    provider.pool.fork(
      targetRecord({ storageDir: "/srv/pool", baseDomain: "base" }, "pool"),
      {
        instanceID: fixtureInstance,
        installID: fixtureInstall,
        ttlExpiresAt: 1,
      },
    )
  );
  assert(defined);
  assertEquals(cleanupAttempts, 0);
  assert(error instanceof TargetError);
  assertEquals(error.code, "fork_cleanup_failed");
});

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
function createStatefulFakeLibvirt(initialDomains: FakeDomain[] = []) {
  const domains = new Map<string, FakeDomain>(
    initialDomains.map((d) => [d.name, { ...d, disks: [...d.disks] }]),
  );
  const virshCalls: string[][] = [];
  const commandCalls: { program: string; args: string[] }[] = [];
  let uuidCounter = 1;

  function nextUuid(): string {
    const hex = String(uuidCounter++).padStart(12, "0");
    return `11111111-2222-3333-4444-${hex}`;
  }

  function findDomain(id: string): FakeDomain | undefined {
    return domains.get(id) ?? [...domains.values()].find((d) => d.uuid === id);
  }

  function handleVirsh(args: readonly string[]): Promise<VirshOutput> {
    virshCalls.push([...args]);
    // args starts with ["-c", uri, cmd, ...]
    const cmd = args[2];
    const rest = args.slice(3);

    if (cmd === "list") {
      return Promise.resolve({
        code: 0,
        stdout: [...domains.values()].map((d) =>
          rest.includes("--uuid") ? d.uuid : d.name
        ).join("\n") + "\n",
        stderr: "",
      });
    }

    if (cmd === "domuuid") {
      const name = rest.at(-1)!;
      const dom = findDomain(name);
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
      const dom = findDomain(name);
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
      const dom = findDomain(name);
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
      const dom = findDomain(name);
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
      const dom = findDomain(name);
      if (!dom) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: `error: failed to get domain '${name}'\n`,
        });
      }
      domains.delete(dom.name);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "domifaddr") {
      const name = rest.at(-1)!;
      const dom = findDomain(name);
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
      const dom = findDomain(name);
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
      const dom = findDomain(name);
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
  ): Promise<VirshOutput> {
    commandCalls.push({ program, args: [...args] });
    if (program === "/bin/sh") {
      return await defaultLocalCommandRunner(program, args);
    }
    if (program === "virt-clone" || args.includes("virt-clone")) {
      if (program === "flock") {
        await Deno.remove(join(args[2], ".otk-clone-ready"));
      }
      const nameIdx = args.indexOf("--name");
      const uuidIdx = args.indexOf("--uuid");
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
        uuid: uuidIdx >= 0 ? args[uuidIdx + 1] : nextUuid(),
        running: false,
        disks,
      });
      return { code: 0, stdout: `Clone '${cloneName}' created.\n`, stderr: "" };
    }
    if (program === "uvm-fork") {
      const cloneName = args[1];
      const dirIdx = args.indexOf("--storage-dir");
      const overlayDir = args[dirIdx + 1];
      await Deno.mkdir(overlayDir, { recursive: true });
      const overlayFile = join(overlayDir, "vm  disk.qcow2");
      const sharedFile = join(overlayDir, "..", "shared-seed.img");
      await Deno.writeTextFile(sharedFile, "shared seed");
      await Deno.writeTextFile(overlayFile, `uvm-fork-overlay-${cloneName}`);
      domains.set(cloneName, {
        name: cloneName,
        uuid: nextUuid(),
        running: false,
        disks: [
          { target: "vda", source: overlayFile, device: "disk", type: "file" },
          // Simulate an attached shared image inside the pool, outside the instance.
          {
            target: "vdb",
            source: sharedFile,
            device: "disk",
            type: "file",
          },
        ],
      });
      return {
        code: 0,
        stdout: JSON.stringify({
          domain: cloneName,
          overlayPaths: [
            overlayFile,
            sharedFile,
          ],
        }),
        stderr: "",
      };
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
  const root = await Deno.makeTempDir({
    dir: poolFixtureDir(),
    prefix: "otk-libvirt-pool-",
  });
  try {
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
    ]);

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

    // Fork 1 via virt-clone.
    const fork1 = await provider.pool.fork(poolRecord, {
      instanceID: "f-111111111111",
      installID: "install-alpha",
      ttlExpiresAt: Date.now() + 3_600_000,
    });

    assertEquals(fork1.config.domain, "otk-f-111111111111");
    assertEquals(fork1.config.domainUuid, fork1.externalRef);
    const forkTarget = targetRecord(fork1.config);
    const forkDomain = fake.domains.get("otk-f-111111111111")!;
    forkDomain.ip = "192.168.122.55";
    assertEquals((await provider.status(forkTarget)).address, forkDomain.ip);
    assertEquals(fork1.config.host, undefined);
    assertEquals(
      (await provider.status({
        ...forkTarget,
        id: "f-111111111111",
        config: { ...fork1.config, host: "192.168.122.54" },
      })).address,
      forkDomain.ip,
    );
    assertEquals(
      (await provider.status(
        targetRecord({ ...fork1.config, host: "192.168.122.56" }),
      )).address,
      "192.168.122.56",
    );
    const tracked1 = fork1.destroyMeta.overlayPaths as string[];
    assertEquals(tracked1, [join(storageDir, "f-111111111111", "vda.qcow2")]);
    await Deno.stat(tracked1[0]); // Overlay disk exists on disk.

    // libvirt applies the namespace prefix to the unqualified input.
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
      join(storageDir, "f-222222222222", "vm  disk.qcow2"),
    ]);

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
    assertEquals(remaining[0].destroyMeta.overlayPaths, tracked2);
    await provider.pool.destroy(
      remaining[0].destroyMeta,
      remaining[0].externalRef,
    );
    assert(!fake.domains.has("otk-f-222222222222"));
    await assertRejects(() => Deno.stat(tracked2[0]), Deno.errors.NotFound);
    assertEquals(
      await Deno.readTextFile(join(storageDir, "shared-seed.img")),
      "shared seed",
    );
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
  let uuid = "eeeeeeee-1111-2222-3333-444444444444";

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
        uuid = /'--uuid' '([^']+)'/.exec(script)?.[1] ?? uuid;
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
        out = defined
          ? (script.includes("'--uuid'") ? `${uuid}\n` : "otk-f-lan000000001\n")
          : "\n";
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
  assertEquals(forked.config.host, undefined);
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
