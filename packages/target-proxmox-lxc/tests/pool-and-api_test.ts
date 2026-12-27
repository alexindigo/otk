// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createHash } from "node:crypto";
import * as https from "node:https";
import { join } from "@std/path";
import { TargetError, type TargetRecord } from "@otk/target-contract";
import {
  createProxmoxLxcProvider,
  type PctRunner,
  type PveHttpClient,
  type PveHttpRequest,
  type PveHttpResponse,
} from "../mod.ts";

interface FakeContainer {
  ctid: number;
  hostname: string;
  status: "running" | "stopped";
  unprivileged?: number; // undefined = omitted, 0 = privileged, 1 = unprivileged
  features?: string;
  description?: string;
  tags?: string;
  net0?: string;
  cores?: number;
  memory?: number;
  ipv4?: string;
  snapshots: Array<{ name: string; createdAt: number }>;
}

interface FakePctState {
  containers: Map<number, FakeContainer>;
  raceCollisionCtids: Set<number>;
  dropFeaturesOnSet: boolean;
  percentEncodeDescription: boolean;
  commands: string[][];
  ipDiscoveryCalls: number;
}

function createStatefulFakePct(
  initial: FakeContainer[],
): { runner: PctRunner; state: FakePctState } {
  const state: FakePctState = {
    containers: new Map(
      initial.map((ct) => [ct.ctid, { ...ct, snapshots: [...ct.snapshots] }]),
    ),
    raceCollisionCtids: new Set(),
    dropFeaturesOnSet: false,
    percentEncodeDescription: false,
    commands: [],
    ipDiscoveryCalls: 0,
  };

  const formatConfig = (ct: FakeContainer): string => {
    const lines: string[] = [
      `arch: amd64`,
      `hostname: ${ct.hostname}`,
    ];
    if (ct.description !== undefined) {
      const rendered = state.percentEncodeDescription
        ? `${ct.description.replaceAll("%", "%25").replaceAll("\n", "%0A")}%0A`
        : ct.description;
      lines.push(`description: ${rendered}`);
    }
    if (ct.features !== undefined) {
      lines.push(`features: ${ct.features}`);
    }
    if (ct.net0 !== undefined) {
      lines.push(`net0: ${ct.net0}`);
    }
    if (ct.tags !== undefined) {
      lines.push(`tags: ${ct.tags}`);
    }
    if (ct.unprivileged !== undefined) {
      lines.push(`unprivileged: ${ct.unprivileged}`);
    }
    return lines.join("\n") + "\n";
  };

  const runner: PctRunner = (args) => {
    state.commands.push([...args]);
    const cmd = args[0];

    if (cmd === "list") {
      const rows = ["VMID       Status     Lock         Name"];
      for (
        const ct of [...state.containers.values()].sort((a, b) =>
          a.ctid - b.ctid
        )
      ) {
        rows.push(
          `${ct.ctid}       ${
            ct.status.padEnd(10)
          }              ${ct.hostname}`,
        );
      }
      return Promise.resolve({
        code: 0,
        stdout: rows.join("\n") + "\n",
        stderr: "",
      });
    }

    if (cmd === "status") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr:
            `Configuration file 'nodes/agora/lxc/${ctid}.conf' does not exist\n`,
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: `status: ${ct.status}\n`,
        stderr: "",
      });
    }

    if (cmd === "config") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr:
            `Configuration file 'nodes/agora/lxc/${ctid}.conf' does not exist\n`,
        });
      }
      return Promise.resolve({ code: 0, stdout: formatConfig(ct), stderr: "" });
    }

    if (cmd === "clone") {
      const templateCtid = Number(args[1]);
      const newCtid = Number(args[2]);
      const tpl = state.containers.get(templateCtid);
      if (!tpl) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${templateCtid} does not exist\n`,
        });
      }
      if (state.raceCollisionCtids.delete(newCtid)) {
        // Simulate another process claiming this CTID between `pct list` and `pct clone`.
        state.containers.set(newCtid, {
          ctid: newCtid,
          hostname: `raced-${newCtid}`,
          status: "stopped",
          unprivileged: 1,
          description: "other-owner",
          snapshots: [],
        });
        return Promise.resolve({
          code: 255,
          stdout: "",
          stderr: `CT ${newCtid} already exists\n`,
        });
      }
      if (state.containers.has(newCtid)) {
        return Promise.resolve({
          code: 255,
          stdout: "",
          stderr: `CT ${newCtid} already exists\n`,
        });
      }
      const hostIdx = args.indexOf("--hostname");
      const hostname = hostIdx >= 0 ? args[hostIdx + 1] : `ct-${newCtid}`;
      // Realistic Proxmox clone: inherits template features, description, tags, unprivileged, net0.
      state.containers.set(newCtid, {
        ctid: newCtid,
        hostname,
        status: "stopped",
        unprivileged: tpl.unprivileged,
        features: tpl.features,
        description: tpl.description,
        tags: tpl.tags,
        net0: tpl.net0,
        ipv4: `10.99.0.${newCtid % 250 || 2}`,
        snapshots: [],
      });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "set") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      for (let i = 2; i < args.length; i += 2) {
        const flag = args[i];
        const value = args[i + 1];
        if (flag === "--features") {
          ct.features = state.dropFeaturesOnSet ? "nesting=1" : value;
        } else if (flag === "--description") {
          ct.description = value;
        } else if (flag === "--tags") {
          ct.tags = value;
        } else if (flag === "--net0") {
          ct.net0 = value;
        } else if (flag === "--cores") {
          ct.cores = Number(value);
        } else if (flag === "--memory") {
          ct.memory = Number(value);
        }
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "start") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      ct.status = "running";
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "shutdown" || cmd === "stop") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      ct.status = "stopped";
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "destroy") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      if (ct.status === "running") {
        return Promise.resolve({
          code: 255,
          stdout: "",
          stderr: `CT ${ctid} is running\n`,
        });
      }
      state.containers.delete(ctid);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "exec") {
      state.ipDiscoveryCalls++;
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct || !ct.ipv4) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "" });
      }
      return Promise.resolve({
        code: 0,
        stdout:
          `2: eth0@if9 inet ${ct.ipv4}/24 brd 10.99.0.255 scope global eth0\n`,
        stderr: "",
      });
    }

    if (cmd === "listsnapshot") {
      const ctid = Number(args[1]);
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      const lines = ct.snapshots.map((s) =>
        `\`-> ${s.name}   2026-12-16 10:00:00   snapshot`
      );
      lines.push("`-> current   You are here!");
      return Promise.resolve({
        code: 0,
        stdout: lines.join("\n") + "\n",
        stderr: "",
      });
    }

    if (cmd === "snapshot") {
      const ctid = Number(args[1]);
      const name = args[2];
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      ct.snapshots.push({ name, createdAt: Math.floor(Date.now() / 1000) });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "rollback") {
      const ctid = Number(args[1]);
      const name = args[2];
      const ct = state.containers.get(ctid);
      if (!ct || !ct.snapshots.some((s) => s.name === name)) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `snapshot ${name} not found\n`,
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (cmd === "delsnapshot") {
      const ctid = Number(args[1]);
      const name = args[2];
      const ct = state.containers.get(ctid);
      if (!ct) {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr: `CT ${ctid} does not exist\n`,
        });
      }
      ct.snapshots = ct.snapshots.filter((s) => s.name !== name);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: `unknown pct subcommand: ${cmd}`,
    });
  };

  return { runner, state };
}

function sshPoolTarget(overrides: Record<string, unknown> = {}): TargetRecord {
  return {
    id: "agora-pool",
    label: "Agora LXC Pool",
    provider: "proxmox-lxc",
    mode: "pool",
    config: {
      node: "agora",
      templateCtid: 900,
      ctidMin: 9000,
      ctidMax: 9005,
      cloneMode: "full",
      storage: "local-zfs",
      bridge: "vmbr1",
      ipConfig: "dhcp",
      maxInstances: 4,
      maxTtlHours: 12,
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

Deno.test("pool (SSH pct): refuses privileged templates (unprivileged=0 or missing)", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 900,
      hostname: "priv-zero",
      status: "stopped",
      unprivileged: 0,
      features: "keyctl=1",
      snapshots: [],
    },
    {
      ctid: 901,
      hostname: "priv-missing",
      status: "stopped",
      unprivileged: undefined,
      snapshots: [],
    },
  ]);

  const provider = createProxmoxLxcProvider({ pct: runner });

  const err0 = await assertRejects(
    () =>
      provider.pool.fork(sshPoolTarget({ templateCtid: 900 }), {
        instanceID: "f-aaaa1111",
        installID: "inst-1",
        ttlExpiresAt: Date.now() + 3600_000,
      }),
    TargetError,
  );
  assertEquals(err0.code, "privileged_template_rejected");

  const errMissing = await assertRejects(
    () =>
      provider.pool.fork(sshPoolTarget({ templateCtid: 901 }), {
        instanceID: "f-bbbb2222",
        installID: "inst-1",
        ttlExpiresAt: Date.now() + 3600_000,
      }),
    TargetError,
  );
  assertEquals(errMissing.code, "privileged_template_rejected");

  // Confirm ZERO clone commands were ever executed.
  assertEquals(state.commands.some((c) => c[0] === "clone"), false);
  assertEquals(state.containers.size, 2);
});

Deno.test("pool (SSH pct): merges nesting=1 preserving existing features, overwrites inherited notes/tags, retries CTID collision, skips IP wait for pct-exec", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 900,
      hostname: "arch-template",
      status: "stopped",
      unprivileged: 1,
      features: "keyctl=1,fuse=1",
      description: "Inherited template notes - DO NOT TRUST",
      tags: "template;gold",
      net0: "name=eth0,bridge=vmbr0,ip=10.0.0.2/24,type=veth",
      snapshots: [],
    },
    // Pre-occupied CTID 9000.
    {
      ctid: 9000,
      hostname: "existing-9000",
      status: "running",
      unprivileged: 1,
      description: "user-owned-container",
      tags: "manual",
      snapshots: [],
    },
  ]);
  // Race collision on 9001: free during `pct list`, claimed right before `pct clone`!
  state.raceCollisionCtids.add(9001);

  const provider = createProxmoxLxcProvider({ pct: runner });
  const overridesError = await assertRejects(
    () =>
      provider.pool.fork(sshPoolTarget(), {
        instanceID: "f-1234abcd",
        installID: "install-alpha",
        ttlExpiresAt: Date.now() + 3600_000,
        overrides: { workspace: "/other" },
      }),
    TargetError,
    "Unsupported Proxmox LXC fork override: workspace",
  );
  assertEquals([overridesError.code, overridesError.status], [
    "invalid_override",
    400,
  ]);
  assertEquals(state.commands, []);

  const fork = await provider.pool.fork(sshPoolTarget(), {
    instanceID: "f-1234abcd",
    installID: "install-alpha",
    ttlExpiresAt: Date.now() + 3600_000,
    overrides: {},
  });

  // Skipped 9000 (occupied), retried past 9001 (race collision), landed on 9002!
  assertEquals(fork.externalRef, "agora/9002");
  assertEquals(fork.config.ctid, 9002);
  assertEquals(fork.destroyMeta.ctid, 9002);
  assertEquals(fork.destroyMeta.instanceID, "f-1234abcd");
  assertEquals(fork.destroyMeta.installID, "install-alpha");

  // Verify live CT 9002 state: merged features, overwritten description & tags, merged net0, running.
  const cloned = state.containers.get(9002)!;
  assertEquals(cloned.status, "running");
  assertEquals(cloned.features, "keyctl=1,fuse=1,nesting=1");
  assertEquals(cloned.description, "otk-managed=f-1234abcd");
  assertEquals(cloned.tags, "otk;otk-install-install-alpha");
  assert(cloned.net0?.includes("bridge=vmbr1"));
  assert(cloned.net0?.includes("ip=dhcp"));

  // Verify zero guest IP discovery wait happened for pct-exec!
  assertEquals(state.ipDiscoveryCalls, 0);

  // Verify read-back check catches feature clobbering and cleans up the failed clone.
  state.dropFeaturesOnSet = true;
  let failedCheckpoints = 0;
  const errVerify = await assertRejects(
    () =>
      provider.pool.fork(sshPoolTarget(), {
        instanceID: "f-badfeat1",
        installID: "install-alpha",
        ttlExpiresAt: Date.now() + 3600_000,
        recordDestroyMeta() {
          failedCheckpoints++;
        },
      }),
    TargetError,
  );
  assertEquals(errVerify.code, "clone_verification_failed");
  assertEquals(failedCheckpoints, 0);
  // Clone 9003 must have been cleaned up on failure.
  assertEquals(state.containers.has(9003), false);
});

Deno.test("pool (SSH pct): decodes Proxmox VE 9 percent-encoded description during fork/listManaged/destroy and checkpoints destroyMeta before start", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 900,
      hostname: "debian13-template",
      status: "stopped",
      unprivileged: 1,
      features: "keyctl=1",
      description: "Template description",
      tags: "template",
      snapshots: [],
    },
  ]);
  state.percentEncodeDescription = true;

  const timeline: string[] = [];
  const checkpoints: Array<{
    readonly externalRef: string;
    readonly destroyMeta: Readonly<Record<string, unknown>>;
  }> = [];

  const trackedRunner: PctRunner = (args, options) => {
    timeline.push(`pct:${args[0]}`);
    return runner(args, options);
  };

  const provider = createProxmoxLxcProvider({ pct: trackedRunner });
  const fork = await provider.pool.fork(sshPoolTarget(), {
    instanceID: "f-pve90001",
    installID: "install-agora",
    ttlExpiresAt: Date.now() + 3600_000,
    recordDestroyMeta(externalRef, destroyMeta) {
      timeline.push("recordDestroyMeta");
      checkpoints.push({ externalRef, destroyMeta: { ...destroyMeta } });
    },
  });

  assertEquals(fork.externalRef, "agora/9000");
  assertEquals(fork.config.ctid, 9000);
  assertEquals(checkpoints.length, 1);
  assertEquals(checkpoints[0].externalRef, fork.externalRef);
  assertEquals(checkpoints[0].destroyMeta, fork.destroyMeta);

  const checkpointIdx = timeline.indexOf("recordDestroyMeta");
  const startIdx = timeline.indexOf("pct:start");
  const lastConfigIdx = timeline.lastIndexOf("pct:config");
  assert(
    checkpointIdx > lastConfigIdx,
    `Expected recordDestroyMeta after post-clone config read-back: ${
      timeline.join(", ")
    }`,
  );
  assert(
    startIdx > checkpointIdx,
    `Expected recordDestroyMeta before pct start: ${timeline.join(", ")}`,
  );

  const managed = await provider.pool.listManaged!(
    sshPoolTarget(),
    "install-agora",
  );
  assertEquals(managed.length, 1);
  assertEquals(managed[0].instanceID, "f-pve90001");
  assertEquals(managed[0].externalRef, "agora/9000");

  await provider.pool.destroy(fork.destroyMeta, fork.externalRef);
  assertEquals(state.containers.has(9000), false);
});

Deno.test("pool (SSH pct): validateForkOverrides and pct set apply --cores and --memory before start", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 900,
      hostname: "debian13-template",
      status: "stopped",
      unprivileged: 1,
      features: "keyctl=1",
      snapshots: [],
    },
  ]);

  const provider = createProxmoxLxcProvider({ pct: runner });
  const pool = sshPoolTarget();

  assert(typeof provider.pool.validateForkOverrides === "function");
  provider.pool.validateForkOverrides(pool, undefined);
  provider.pool.validateForkOverrides(pool, {});
  provider.pool.validateForkOverrides(pool, { cores: 2, memory: 2048 });

  const badOverride = assertThrows(
    () => provider.pool.validateForkOverrides!(pool, { memory: 128 }),
    TargetError,
  );
  assertEquals([badOverride.code, badOverride.status], [
    "invalid_override",
    400,
  ]);
  const unknownOverride = assertThrows(
    () => provider.pool.validateForkOverrides!(pool, { region: "sfo3" }),
    TargetError,
    "Unsupported Proxmox LXC fork override: region",
  );
  assertEquals([unknownOverride.code, unknownOverride.status], [
    "invalid_override",
    400,
  ]);
  assertEquals(state.commands, []);

  // Fork with explicit cores + memory passes --cores and --memory in pct set BEFORE pct start.
  const sized = await provider.pool.fork(pool, {
    instanceID: "f-sized001",
    installID: "install-alpha",
    ttlExpiresAt: Date.now() + 3600_000,
    overrides: { cores: 2, memory: 2048 },
  });
  assertEquals(sized.externalRef, "agora/9000");
  const setIdx = state.commands.findIndex((c) =>
    c[0] === "set" && c[1] === "9000"
  );
  const startIdx = state.commands.findIndex((c) =>
    c[0] === "start" && c[1] === "9000"
  );
  assert(setIdx >= 0 && startIdx > setIdx, "Expected pct set before pct start");
  const setArgs = state.commands[setIdx];
  assertEquals(setArgs[setArgs.indexOf("--cores") + 1], "2");
  assertEquals(setArgs[setArgs.indexOf("--memory") + 1], "2048");
  assertEquals(state.containers.get(9000)?.cores, 2);
  assertEquals(state.containers.get(9000)?.memory, 2048);

  // Fork without overrides omits --cores and --memory from pct set.
  const unsized = await provider.pool.fork(pool, {
    instanceID: "f-default1",
    installID: "install-alpha",
    ttlExpiresAt: Date.now() + 3600_000,
  });
  assertEquals(unsized.externalRef, "agora/9001");
  const defaultSetArgs = state.commands.find((c) =>
    c[0] === "set" && c[1] === "9001"
  )!;
  assertEquals(defaultSetArgs.includes("--cores"), false);
  assertEquals(defaultSetArgs.includes("--memory"), false);
});

Deno.test("pool (SSH pct): triple-verified destroy refuses any mismatch and succeeds idempotently when verified or absent", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 9002,
      hostname: "otk-f-1234abcd",
      status: "running",
      unprivileged: 1,
      features: "keyctl=1,fuse=1,nesting=1",
      description: "otk-managed=f-1234abcd",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
    {
      ctid: 9003,
      hostname: "manual-ct",
      status: "running",
      unprivileged: 1,
      description: "production-database",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
    {
      ctid: 9004,
      hostname: "other-install-ct",
      status: "running",
      unprivileged: 1,
      description: "otk-managed=f-9999eeee",
      tags: "otk;otk-install-install-beta",
      snapshots: [],
    },
  ]);

  const provider = createProxmoxLxcProvider({ pct: runner });
  const baseMgmt = {
    provider: "proxmox-lxc",
    node: "agora",
    managementTransport: "ssh",
    managementHost: "agora.home",
    managementSshUser: "otk-lxc",
    managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
  };

  // 1. Mismatched externalRef CTID -> refuses, CT 9002 untouched & still running!
  const errRef = await assertRejects(
    () =>
      provider.pool.destroy(
        {
          ...baseMgmt,
          ctid: 9002,
          instanceID: "f-1234abcd",
          installID: "install-alpha",
        },
        "agora/9999",
      ),
    TargetError,
  );
  assertEquals(errRef.code, "destroy_ownership_mismatch");
  assertEquals(state.containers.get(9002)?.status, "running");

  // 2. Mismatched description (non-OTK CT 9003) -> refuses, CT 9003 untouched!
  const errDesc = await assertRejects(
    () =>
      provider.pool.destroy(
        {
          ...baseMgmt,
          ctid: 9003,
          instanceID: "f-1234abcd",
          installID: "install-alpha",
        },
        "agora/9003",
      ),
    TargetError,
  );
  assertEquals(errDesc.code, "destroy_ownership_mismatch");
  assertEquals(state.containers.get(9003)?.status, "running");

  // 3. Mismatched install tag (CT 9004 belongs to install-beta) -> refuses, CT 9004 untouched!
  const errTag = await assertRejects(
    () =>
      provider.pool.destroy(
        {
          ...baseMgmt,
          ctid: 9004,
          instanceID: "f-9999eeee",
          installID: "install-alpha",
        },
        "agora/9004",
      ),
    TargetError,
  );
  assertEquals(errTag.code, "destroy_ownership_mismatch");
  assertEquals(state.containers.get(9004)?.status, "running");

  // 4. All three match -> stops and destroys CT 9002 with `--purge 1`!
  const meta9002 = {
    ...baseMgmt,
    ctid: 9002,
    instanceID: "f-1234abcd",
    installID: "install-alpha",
  };
  await provider.pool.destroy(meta9002, "agora/9002");
  assertEquals(state.containers.has(9002), false);
  assert(
    state.commands.some((c) =>
      c[0] === "destroy" && c[1] === "9002" && c.includes("--purge")
    ),
  );

  // 5. Idempotent when CT is already absent!
  await provider.pool.destroy(meta9002, "agora/9002");
});

Deno.test("pool (SSH pct): listManaged discovers orphaned CTs in range for matching installID and reconciles via destroy", async () => {
  const { runner, state } = createStatefulFakePct([
    // Template (ignored)
    {
      ctid: 900,
      hostname: "tpl",
      status: "stopped",
      unprivileged: 1,
      snapshots: [],
    },
    // Outside range (ignored even with matching markers)
    {
      ctid: 8999,
      hostname: "outside-range",
      status: "running",
      unprivileged: 1,
      description: "otk-managed=f-outside1",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
    // In range, matching install-alpha -> MUST discover
    {
      ctid: 9001,
      hostname: "orphan-1",
      status: "running",
      unprivileged: 1,
      description: "otk-managed=f-orphan01",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
    // In range, different install -> ignored
    {
      ctid: 9002,
      hostname: "other-install",
      status: "running",
      unprivileged: 1,
      description: "otk-managed=f-other002",
      tags: "otk;otk-install-install-beta",
      snapshots: [],
    },
    // In range, missing otk-managed description -> ignored
    {
      ctid: 9003,
      hostname: "manual-in-range",
      status: "running",
      unprivileged: 1,
      description: "manual-ct",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
    // In range, matching install-alpha -> MUST discover
    {
      ctid: 9004,
      hostname: "orphan-2",
      status: "stopped",
      unprivileged: 1,
      description: "otk-managed=f-orphan02",
      tags: "otk;otk-install-install-alpha",
      snapshots: [],
    },
  ]);

  const provider = createProxmoxLxcProvider({ pct: runner });
  const managed = await provider.pool.listManaged!(
    sshPoolTarget(),
    "install-alpha",
  );
  assertEquals(
    managed.map((m) => ({
      instanceID: m.instanceID,
      externalRef: m.externalRef,
    })),
    [
      { instanceID: "f-orphan01", externalRef: "agora/9001" },
      { instanceID: "f-orphan02", externalRef: "agora/9004" },
    ],
  );

  // Destroy every discovered orphan cleanly via returned destroyMeta.
  for (const item of managed) {
    await provider.pool.destroy(item.destroyMeta, item.externalRef);
  }
  assertEquals(state.containers.has(9001), false);
  assertEquals(state.containers.has(9004), false);
  // Non-matching CTs remain completely untouched.
  assertEquals(state.containers.has(8999), true);
  assertEquals(state.containers.has(9002), true);
  assertEquals(state.containers.has(9003), true);
});

Deno.test("static lifecycle & snapshots over stateful fake pct", async () => {
  const { runner, state } = createStatefulFakePct([
    {
      ctid: 201,
      hostname: "dev-lxc",
      status: "stopped",
      unprivileged: 1,
      snapshots: [],
    },
  ]);
  const provider = createProxmoxLxcProvider({ pct: runner });
  const target: TargetRecord = {
    id: "dev-201",
    label: "Dev 201",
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
  assertEquals((await provider.status(target)).state, "running");

  await provider.snapshots.create(target, "clean-1");
  assertEquals(
    (await provider.snapshots.list(target)).map((s) => s.name),
    ["clean-1"],
  );
  await provider.snapshots.revert(target, "clean-1");
  await provider.snapshots.delete(target, "clean-1");
  assertEquals(await provider.snapshots.list(target), []);

  await provider.stop(target);
  assertEquals(state.containers.get(201)?.status, "stopped");
});

Deno.test("PVE HTTPS API: secret resolution, UPID task polling, pool fork/collision/nesting/destroy/listManaged, and snapshots", async () => {
  const expectedToken = "root@pam!otk=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const containers = new Map<number, FakeContainer>([
    [
      900,
      {
        ctid: 900,
        hostname: "tpl-unpriv",
        status: "stopped",
        unprivileged: 1,
        features: "keyctl=1,fuse=1",
        description: "Template original notes",
        tags: "template",
        net0: "name=eth0,bridge=vmbr0,ip=dhcp,type=veth",
        snapshots: [],
      },
    ],
    [
      901,
      {
        ctid: 901,
        hostname: "tpl-priv",
        status: "stopped",
        unprivileged: 0,
        snapshots: [],
      },
    ],
  ]);

  let taskCounter = 0;
  const tasks = new Map<
    string,
    { pollsRemaining: number; exitstatus: string }
  >();
  const raceCollisionCtids = new Set<number>([9100]);
  const receivedAuthHeaders: string[] = [];
  let totalTaskPolls = 0;

  const enqueueTask = (pollsRemaining: number, exitstatus = "OK"): string => {
    taskCounter++;
    const upid =
      `UPID:agora:00001000:0000000${taskCounter}:67600000:vzclone:900:root@pam!otk:`;
    tasks.set(upid, { pollsRemaining, exitstatus });
    return upid;
  };

  const jsonResp = (status: number, payload: unknown): PveHttpResponse => ({
    status,
    body: JSON.stringify(payload),
  });

  const fakeHttp: PveHttpClient = (req: PveHttpRequest) => {
    receivedAuthHeaders.push(req.headers.Authorization ?? "");
    assertEquals(req.headers.Authorization, `PVEAPIToken=${expectedToken}`);
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api2\/json/, "");
    const form = new URLSearchParams(req.body ?? "");

    // Task polling endpoint
    const taskMatch = /^\/nodes\/agora\/tasks\/([^/]+)\/status$/.exec(path);
    if (req.method === "GET" && taskMatch) {
      totalTaskPolls++;
      const upid = decodeURIComponent(taskMatch[1]);
      const task = tasks.get(upid);
      if (!task) {
        return Promise.resolve(jsonResp(404, { message: "task not found" }));
      }
      if (task.pollsRemaining > 0) {
        task.pollsRemaining--;
        return Promise.resolve(jsonResp(200, { data: { status: "running" } }));
      }
      return Promise.resolve(
        jsonResp(200, {
          data: { status: "stopped", exitstatus: task.exitstatus },
        }),
      );
    }

    // List containers
    if (req.method === "GET" && path === "/nodes/agora/lxc") {
      return Promise.resolve(
        jsonResp(200, {
          data: [...containers.values()].map((ct) => ({
            vmid: ct.ctid,
            status: ct.status,
            name: ct.hostname,
            tags: ct.tags,
          })),
        }),
      );
    }

    // Container config GET/PUT
    const cfgMatch = /^\/nodes\/agora\/lxc\/(\d+)\/config$/.exec(path);
    if (cfgMatch) {
      const ctid = Number(cfgMatch[1]);
      const ct = containers.get(ctid);
      if (!ct) {
        return Promise.resolve(
          jsonResp(500, {
            message:
              `Configuration file 'nodes/agora/lxc/${ctid}.conf' does not exist`,
          }),
        );
      }
      if (req.method === "GET") {
        return Promise.resolve(
          jsonResp(200, {
            data: {
              hostname: ct.hostname,
              ...(ct.unprivileged !== undefined
                ? { unprivileged: ct.unprivileged }
                : {}),
              ...(ct.features !== undefined ? { features: ct.features } : {}),
              ...(ct.description !== undefined
                ? { description: ct.description }
                : {}),
              ...(ct.tags !== undefined ? { tags: ct.tags } : {}),
              ...(ct.net0 !== undefined ? { net0: ct.net0 } : {}),
            },
          }),
        );
      }
      if (req.method === "PUT") {
        if (form.has("features")) ct.features = form.get("features")!;
        if (form.has("description")) ct.description = form.get("description")!;
        if (form.has("tags")) ct.tags = form.get("tags")!;
        if (form.has("net0")) ct.net0 = form.get("net0")!;
        if (form.has("cores")) ct.cores = Number(form.get("cores"));
        if (form.has("memory")) ct.memory = Number(form.get("memory"));
        return Promise.resolve(jsonResp(200, { data: null }));
      }
    }

    // Clone container
    const cloneMatch = /^\/nodes\/agora\/lxc\/(\d+)\/clone$/.exec(path);
    if (req.method === "POST" && cloneMatch) {
      const tplId = Number(cloneMatch[1]);
      const newId = Number(form.get("newid"));
      const tpl = containers.get(tplId);
      if (!tpl) {
        return Promise.resolve(
          jsonResp(500, { message: `CT ${tplId} does not exist` }),
        );
      }
      if (raceCollisionCtids.delete(newId)) {
        const upid = enqueueTask(1, `CT ${newId} already exists`);
        return Promise.resolve(jsonResp(200, { data: upid }));
      }
      containers.set(newId, {
        ctid: newId,
        hostname: form.get("hostname") ?? `ct-${newId}`,
        status: "stopped",
        unprivileged: tpl.unprivileged,
        features: tpl.features,
        description: tpl.description,
        tags: tpl.tags,
        net0: tpl.net0,
        ipv4: `10.88.0.${newId % 250 || 2}`,
        snapshots: [],
      });
      const upid = enqueueTask(2, "OK");
      return Promise.resolve(jsonResp(200, { data: upid }));
    }

    // Status current/start/shutdown/stop
    const statusMatch =
      /^\/nodes\/agora\/lxc\/(\d+)\/status\/(current|start|shutdown|stop)$/
        .exec(path);
    if (statusMatch) {
      const ctid = Number(statusMatch[1]);
      const action = statusMatch[2];
      const ct = containers.get(ctid);
      if (!ct) {
        return Promise.resolve(
          jsonResp(500, { message: `CT ${ctid} does not exist` }),
        );
      }
      if (action === "current") {
        return Promise.resolve(
          jsonResp(200, { data: { status: ct.status, vmid: ct.ctid } }),
        );
      }
      ct.status = action === "start" ? "running" : "stopped";
      return Promise.resolve(jsonResp(200, { data: enqueueTask(1, "OK") }));
    }

    // Interfaces
    const ifMatch = /^\/nodes\/agora\/lxc\/(\d+)\/interfaces$/.exec(path);
    if (req.method === "GET" && ifMatch) {
      const ct = containers.get(Number(ifMatch[1]));
      if (!ct) return Promise.resolve(jsonResp(404, { message: "not found" }));
      return Promise.resolve(
        jsonResp(200, {
          data: [
            { name: "lo", inet: "127.0.0.1/8" },
            ...(ct.ipv4 ? [{ name: "eth0", inet: `${ct.ipv4}/24` }] : []),
          ],
        }),
      );
    }

    // Destroy container
    const delMatch = /^\/nodes\/agora\/lxc\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && delMatch) {
      const ctid = Number(delMatch[1]);
      if (!containers.has(ctid)) {
        return Promise.resolve(
          jsonResp(500, { message: `CT ${ctid} does not exist` }),
        );
      }
      assertEquals(url.searchParams.get("purge"), "1");
      containers.delete(ctid);
      return Promise.resolve(jsonResp(200, { data: enqueueTask(1, "OK") }));
    }

    // Snapshots
    const snapBase = /^\/nodes\/agora\/lxc\/(\d+)\/snapshot$/.exec(path);
    if (snapBase) {
      const ct = containers.get(Number(snapBase[1]));
      if (!ct) return Promise.resolve(jsonResp(404, { message: "not found" }));
      if (req.method === "GET") {
        return Promise.resolve(
          jsonResp(200, {
            data: [
              ...ct.snapshots.map((s) => ({
                name: s.name,
                snaptime: s.createdAt,
              })),
              { name: "current" },
            ],
          }),
        );
      }
      if (req.method === "POST") {
        ct.snapshots.push({
          name: form.get("snapname")!,
          createdAt: 1700000000,
        });
        return Promise.resolve(jsonResp(200, { data: enqueueTask(1, "OK") }));
      }
    }

    const snapItem =
      /^\/nodes\/agora\/lxc\/(\d+)\/snapshot\/([^/]+)(\/rollback)?$/.exec(path);
    if (snapItem) {
      const ct = containers.get(Number(snapItem[1]));
      const snapName = decodeURIComponent(snapItem[2]);
      if (!ct) return Promise.resolve(jsonResp(404, { message: "not found" }));
      if (req.method === "POST" && snapItem[3] === "/rollback") {
        return Promise.resolve(jsonResp(200, { data: enqueueTask(1, "OK") }));
      }
      if (req.method === "DELETE") {
        ct.snapshots = ct.snapshots.filter((s) => s.name !== snapName);
        return Promise.resolve(jsonResp(200, { data: enqueueTask(1, "OK") }));
      }
    }

    return Promise.resolve(
      jsonResp(404, { message: `Unhandled ${req.method} ${path}` }),
    );
  };

  const provider = createProxmoxLxcProvider({
    httpClient: fakeHttp,
    resolveSecret: (ref) => {
      assertEquals(ref, "env:PROXMOX_API_TOKEN");
      return Promise.resolve(expectedToken);
    },
    taskPollIntervalMs: 1,
    ipDiscoveryDelayMs: 1,
  });

  const apiPool = (templateCtid = 900): TargetRecord => ({
    id: "agora-api-pool",
    label: "Agora API Pool",
    provider: "proxmox-lxc",
    mode: "pool",
    config: {
      node: "agora",
      templateCtid,
      ctidMin: 9100,
      ctidMax: 9105,
      cloneMode: "full",
      managementTransport: "api",
      guestTransport: "ssh",
      workspace: "/home/tester/work",
      apiUrl: "https://agora.home:8006",
      apiTokenRef: "env:PROXMOX_API_TOKEN",
      guestSshUser: "tester",
      guestSshKeyPath: "/home/user/.ssh/guest_ed25519",
    },
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: true, delete: true },
    },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  // 1. Privileged template refused via API.
  const privErr = await assertRejects(
    () =>
      provider.pool.fork(apiPool(901), {
        instanceID: "f-api00001",
        installID: "inst-api",
        ttlExpiresAt: Date.now() + 3600_000,
      }),
    TargetError,
  );
  assertEquals(privErr.code, "privileged_template_rejected");

  // 2. Unprivileged template forks, retries past UPID collision on 9100 -> 9101, merges nesting=1, discovers IP!
  const apiOverrideErr = await assertRejects(
    () =>
      provider.pool.fork(apiPool(900), {
        instanceID: "f-api000bad",
        installID: "inst-api",
        ttlExpiresAt: Date.now() + 3600_000,
        overrides: { cores: 64 },
      }),
    TargetError,
  );
  assertEquals([apiOverrideErr.code, apiOverrideErr.status], [
    "invalid_override",
    400,
  ]);

  const fork = await provider.pool.fork(apiPool(900), {
    instanceID: "f-api00002",
    installID: "inst-api",
    ttlExpiresAt: Date.now() + 3600_000,
    overrides: { cores: 4, memory: 6144 },
  });
  assertEquals(fork.externalRef, "agora/9101");
  assertEquals(fork.config.ctid, 9101);
  assertEquals(fork.config.guestHost, "10.88.0.101");
  assert(totalTaskPolls >= 4, "Expected multi-step UPID task polling");

  const ct = containers.get(9101)!;
  assertEquals(ct.features, "keyctl=1,fuse=1,nesting=1");
  assertEquals(ct.description, "otk-managed=f-api00002");
  assertEquals(ct.tags, "otk;otk-install-inst-api");
  assertEquals(ct.cores, 4);
  assertEquals(ct.memory, 6144);

  // 3. Snapshots via API + task polling.
  const forkTarget: TargetRecord = {
    id: "f-api00002",
    label: "API Fork",
    provider: "proxmox-lxc",
    mode: "static",
    config: fork.config,
    capabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: true, delete: true },
    },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  await provider.snapshots.create(forkTarget, "snap-api");
  assertEquals(
    (await provider.snapshots.list(forkTarget)).map((s) => s.name),
    ["snap-api"],
  );
  await provider.snapshots.revert(forkTarget, "snap-api");
  await provider.snapshots.delete(forkTarget, "snap-api");
  assertEquals(await provider.snapshots.list(forkTarget), []);

  // 4. listManaged discovers CT 9101 via API.
  const managed = await provider.pool.listManaged!(apiPool(900), "inst-api");
  assertEquals(managed.length, 1);
  assertEquals(managed[0].instanceID, "f-api00002");
  assertEquals(managed[0].externalRef, "agora/9101");

  // 5. Triple-verified destroy via API + idempotency.
  await provider.pool.destroy(fork.destroyMeta, fork.externalRef);
  assertEquals(containers.has(9101), false);
  await provider.pool.destroy(fork.destroyMeta, fork.externalRef);
  assert(receivedAuthHeaders.length > 0);
});

Deno.test("PVE HTTPS API TLS fingerprint pinning: accepts matching self-signed cert and rejects mismatch BEFORE transmitting Authorization header", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "otk-pve-tls-" });
  const keyPath = join(tempDir, "key.pem");
  const certPath = join(tempDir, "cert.pem");

  // Generate ephemeral self-signed X.509 certificate for 127.0.0.1.
  const gen = await new Deno.Command("openssl", {
    args: [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
    ],
    stdout: "null",
    stderr: "piped",
  }).output();
  assertEquals(gen.code, 0, new TextDecoder().decode(gen.stderr));

  const keyPem = await Deno.readTextFile(keyPath);
  const certPem = await Deno.readTextFile(certPath);
  // Extract DER bytes from PEM to compute exact SHA-256 fingerprint.
  const derB64 = certPem
    .replace(/-----BEGIN CERTIFICATE-----/, "")
    .replace(/-----END CERTIFICATE-----/, "")
    .replaceAll(/\s+/g, "");
  const derBytes = Uint8Array.from(atob(derB64), (c) => c.charCodeAt(0));
  const realFingerprint = createHash("sha256").update(derBytes).digest("hex");
  const wrongFingerprint = (realFingerprint[0] === "0" ? "1" : "0") +
    realFingerprint.slice(1);

  let serverRequests = 0;
  let lastAuthHeader: string | undefined;

  const server = https.createServer(
    { key: keyPem, cert: certPem },
    (req, res) => {
      serverRequests++;
      lastAuthHeader = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { status: "running", vmid: 201 } }));
    },
  );

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const apiUrl = `https://127.0.0.1:${addr.port}`;

  try {
    const provider = createProxmoxLxcProvider({
      resolveSecret: () => Promise.resolve("root@pam!otk=super-secret-token"),
    });

    // 1. Mismatched fingerprint MUST reject BEFORE any HTTP request reaches the server!
    const badTarget: TargetRecord = {
      id: "tls-bad",
      label: "Bad TLS Pin",
      provider: "proxmox-lxc",
      mode: "static",
      config: {
        node: "agora",
        ctid: 201,
        managementTransport: "api",
        guestTransport: "ssh",
        workspace: "/home/tester/work",
        apiUrl,
        apiTokenRef: "env:PROXMOX_API_TOKEN",
        tlsFingerprint: wrongFingerprint,
        guestSshUser: "tester",
        guestSshKeyPath: "/home/user/.ssh/guest_ed25519",
      },
      capabilities: {},
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const mismatchErr = await assertRejects(
      () => provider.status(badTarget),
      TargetError,
    );
    assertEquals(mismatchErr.code, "tls_fingerprint_mismatch");
    // Crucial security proof: zero HTTP requests reached the server -> PVEAPIToken was NEVER sent!
    assertEquals(serverRequests, 0);
    assertEquals(lastAuthHeader, undefined);

    // 2. Matching fingerprint succeeds cleanly over real TLS!
    const goodTarget: TargetRecord = {
      ...badTarget,
      id: "tls-good",
      config: {
        ...badTarget.config,
        tlsFingerprint: `sha256:${realFingerprint}`,
        guestHost: "127.0.0.1",
      },
    };
    const st = await provider.status(goodTarget);
    assertEquals(st.state, "running");
    assertEquals(serverRequests, 1);
    assertEquals(lastAuthHeader, "PVEAPIToken=root@pam!otk=super-secret-token");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Deno.remove(tempDir, { recursive: true });
  }
});
