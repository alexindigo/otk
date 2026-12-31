// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { TargetRecord } from "@otk/target-contract";
import {
  createProxmoxLxcProvider,
  extractProxmoxLxcEndpoints,
  extractRootfsStorage,
  isEphemeralOtkContainer,
  isProxmoxTemplateConfig,
  parsePctConfigOutput,
  type PctRunner,
  type PveHttpClient,
  resolveDiscoveredLxcWorkspace,
} from "../mod.ts";

function makeTarget(
  id: string,
  provider: string,
  config: Readonly<Record<string, unknown>>,
  mode: "static" | "pool" = "static",
): TargetRecord {
  return {
    id,
    label: id,
    provider,
    mode,
    config,
    capabilities: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

Deno.test("extractProxmoxLxcEndpoints deduplicates SSH and API endpoints and parses helpers", () => {
  const endpoints = extractProxmoxLxcEndpoints([
    makeTarget("agora-pool", "proxmox-lxc", {
      node: "agora",
      managementTransport: "ssh",
      managementHost: "agora.home",
      managementSshUser: "otk-lxc",
      managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      pctUseSudo: true,
    }, "pool"),
    makeTarget("agora-dup", "proxmox-lxc", {
      node: "agora",
      managementTransport: "ssh",
      managementHost: "agora.home",
      managementSshUser: "otk-lxc",
      managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
    }),
    makeTarget("agora-api", "proxmox-lxc", {
      node: "agora",
      managementTransport: "api",
      apiUrl: "https://agora.home:8006",
      apiTokenRef: "env:PROXMOX_API_TOKEN",
      guestTransport: "ssh",
      guestSshUser: "tester",
      guestSshKeyPath: "/home/user/.ssh/id_vm-agent",
    }),
    makeTarget("other", "ssh-target", { host: "10.0.0.5" }),
  ]);

  assertEquals(endpoints.length, 2);
  assertEquals(endpoints[0].key, "ssh:agora:agora.home:22:otk-lxc");
  assertEquals(endpoints[1].key, "api:agora:https://agora.home:8006");
  assertEquals(endpoints[1].guestSsh, {
    guestSshUser: "tester",
    guestSshKeyPath: "/home/user/.ssh/id_vm-agent",
  });

  assertEquals(
    extractRootfsStorage("zfs-nvme:base-9000-disk-0,size=16G"),
    "zfs-nvme",
  );
  assertEquals(extractRootfsStorage(undefined), "local-lvm");

  assertEquals(
    isEphemeralOtkContainer({
      ctid: 9005,
      status: "running",
      name: "otk-f-1234abcd",
    }),
    true,
  );
  assertEquals(
    isEphemeralOtkContainer(
      { ctid: 9006, status: "running", name: "custom-ct" },
      { ctid: 9006, unprivileged: true, description: "otk-managed=f-12345678" },
    ),
    true,
  );
  assertEquals(
    isEphemeralOtkContainer(
      { ctid: 201, status: "running", name: "build-ct" },
      { ctid: 201, unprivileged: true, description: "regular build container" },
    ),
    false,
  );

  // parsePctConfigOutput stops at snapshot sections so snapshot template/rootfs never overwrite live config.
  const parsed = parsePctConfigOutput(
    201,
    [
      "arch: amd64",
      "cores: 4",
      "memory: 4096",
      "rootfs: local-zfs:subvol-201-disk-0,size=16G",
      "unprivileged: 1",
      "",
      "[pre-upgrade]",
      "template: 1",
      "rootfs: old-store:subvol-201-disk-0,size=8G",
    ].join("\n"),
  );
  assertEquals(isProxmoxTemplateConfig(parsed), false);
  assertEquals(extractRootfsStorage(parsed.raw?.rootfs), "local-zfs");

  // Workspace resolution never assigns /root/work to non-root guest SSH users.
  assertEquals(resolveDiscoveredLxcWorkspace("pct-exec"), "/root/work");
  assertEquals(resolveDiscoveredLxcWorkspace("ssh", "root"), "/root/work");
  assertEquals(
    resolveDiscoveredLxcWorkspace("ssh", "tester", "/root/work"),
    "/home/tester/work",
  );
  assertEquals(
    resolveDiscoveredLxcWorkspace("ssh", "tester", "/srv/builds"),
    "/srv/builds",
  );
  assertEquals(
    resolveDiscoveredLxcWorkspace("ssh", "builder"),
    "/home/builder/work",
  );
});

Deno.test("ProxmoxLxcProvider.discover lists static LXC containers and template pools via SSH, skipping ephemeral forks", async () => {
  const pct: PctRunner = (args) => {
    if (args[0] === "list") {
      return Promise.resolve({
        code: 0,
        stdout: [
          "VMID       Status     Lock         Name",
          "201        running                 airgraph-lxc",
          "9000       stopped                 debian13-base",
          "9001       running                 otk-f-abcdef12",
          "9002       running                 tagged-fork",
          "9003       stopped                 privileged-tpl",
          "9004       running                 vanished-ct",
          "9005       running                 broken-config-ct",
        ].join("\n"),
        stderr: "",
      });
    }
    if (args[0] === "config") {
      const ctid = args[1];
      if (ctid === "201") {
        return Promise.resolve({
          code: 0,
          stdout:
            "arch: amd64\ncores: 4\nmemory: 4096\nrootfs: local-lvm:vm-201-disk-0,size=16G\nunprivileged: 1\n",
          stderr: "",
        });
      }
      if (ctid === "9000") {
        return Promise.resolve({
          code: 0,
          stdout:
            "arch: amd64\ntemplate: 1\nrootfs: fast-nvme:base-9000-disk-0,size=8G\nunprivileged: 1\n",
          stderr: "",
        });
      }
      if (ctid === "9002") {
        return Promise.resolve({
          code: 0,
          stdout: "#otk-managed%3Dtrue\nunprivileged: 1\n",
          stderr: "",
        });
      }
      if (ctid === "9003") {
        return Promise.resolve({
          code: 0,
          stdout: "arch: amd64\ntemplate: 1\nunprivileged: 0\n",
          stderr: "",
        });
      }
      if (ctid === "9004") {
        return Promise.resolve({
          code: 2,
          stdout: "",
          stderr:
            "Configuration file 'nodes/agora/lxc/9004.conf' does not exist",
        });
      }
      if (ctid === "9005") {
        return Promise.reject(new Error("transient pct config failure"));
      }
    }
    return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
  };

  const provider = createProxmoxLxcProvider({ pct });
  const presets = await provider.discover({
    existingTargets: [
      makeTarget("agora-debian13-pool", "proxmox-lxc", {
        node: "agora",
        managementTransport: "ssh",
        managementHost: "agora.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
        pctUseSudo: true,
      }, "pool"),
    ],
  });

  assertEquals(presets, [
    {
      id: "ct-9000-debian13-base-pool",
      label: "debian13-base (CT 9000 Pool)",
      detail: "template pool - CT 9000 on agora",
      mode: "pool",
      config: {
        node: "agora",
        managementTransport: "ssh",
        managementHost: "agora.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
        pctUseSudo: true,
        guestTransport: "pct-exec",
        workspace: "/root/work",
        templateCtid: 9000,
        ctidMin: 9001,
        ctidMax: 9099,
        cloneMode: "full",
        storage: "fast-nvme",
        maxInstances: 4,
        maxTtlHours: 24,
      },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    },
    {
      id: "ct-201-airgraph-lxc",
      label: "airgraph-lxc (CT 201)",
      detail: "running - CT 201 on agora - /root/work",
      mode: "static",
      config: {
        node: "agora",
        managementTransport: "ssh",
        managementHost: "agora.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
        pctUseSudo: true,
        guestTransport: "pct-exec",
        workspace: "/root/work",
        ctid: 201,
      },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    },
  ]);
});

Deno.test("ProxmoxLxcProvider.discover supports HTTPS API management without leaking apiTokenRef and survives failing nodes", async () => {
  const httpClient: PveHttpClient = (req) => {
    if (req.url.includes("dead.home")) {
      return Promise.reject(new Error("ECONNREFUSED"));
    }
    if (req.url.endsWith("/nodes/agora/lxc")) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          data: [
            { vmid: 301, status: "running", name: "api-ct" },
            { vmid: 9500, status: "stopped", name: "api-tpl" },
          ],
        }),
      });
    }
    if (req.url.endsWith("/nodes/agora/lxc/301/config")) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ data: { unprivileged: 1 } }),
      });
    }
    if (req.url.endsWith("/nodes/agora/lxc/9500/config")) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          data: {
            unprivileged: 1,
            template: 1,
            rootfs: "ceph-pool:base-9500-disk-0,size=16G",
          },
        }),
      });
    }
    return Promise.resolve({ status: 404, body: "{}" });
  };

  const provider = createProxmoxLxcProvider({
    httpClient,
    resolveSecret: () => Promise.resolve("user@pam!tok=super-secret-value"),
  });

  const presets = await provider.discover({
    existingTargets: [
      makeTarget("agora-api", "proxmox-lxc", {
        node: "agora",
        managementTransport: "api",
        apiUrl: "https://agora.home:8006",
        apiTokenRef: "env:PROXMOX_API_TOKEN",
        guestTransport: "ssh",
        guestSshUser: "tester",
        guestSshKeyPath: "/home/user/.ssh/id_vm-agent",
      }),
      makeTarget("dead-api", "proxmox-lxc", {
        node: "dead",
        managementTransport: "api",
        apiUrl: "https://dead.home:8006",
        apiTokenRef: "env:PROXMOX_API_TOKEN",
        guestTransport: "ssh",
        guestSshUser: "tester",
        guestSshKeyPath: "/home/user/.ssh/id_vm-agent",
      }),
    ],
  });

  assertEquals(presets.length, 2);
  for (const preset of presets) {
    assertEquals("apiTokenRef" in preset.config, false);
    assertEquals(preset.config.apiUrl, "https://agora.home:8006");
    assertEquals(preset.config.guestTransport, "ssh");
    assertEquals(preset.config.guestSshKeyPath, "/home/user/.ssh/id_vm-agent");
    assertEquals(preset.config.workspace, "/home/tester/work");
  }
  assertEquals(presets[0].mode, "pool");
  assertEquals(presets[0].config.storage, "ceph-pool");
  assertEquals(presets[1].mode, "static");
  assertEquals(presets[1].config.ctid, 301);
  assertEquals(
    presets[1].detail,
    "running - CT 301 on agora - /home/tester/work",
  );
});
