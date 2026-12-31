// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { TargetRecord } from "@otk/target-contract";
import {
  createSshTargetProvider,
  extractProxmoxSshEndpoints,
  inferDefaultGuestSshCredentials,
  isWindowsOsType,
  parseQgaNetworkInterfacesIpv4,
  parseQmConfigOutput,
  parseQmListOutput,
  type QmRunner,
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

Deno.test("extractProxmoxSshEndpoints deduplicates Proxmox SSH endpoints and skips API-only targets", () => {
  const endpoints = extractProxmoxSshEndpoints([
    makeTarget("agora-pool-1", "proxmox-lxc", {
      node: "agora",
      managementTransport: "ssh",
      managementHost: "agora.home",
      managementSshUser: "otk-lxc",
      managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      managementKnownHosts: "/home/user/.ssh/known_hosts",
      pctUseSudo: true,
    }, "pool"),
    makeTarget("agora-ct-101", "proxmox-lxc", {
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
    }),
    makeTarget("local-vm", "libvirt-local", {
      uri: "qemu:///session",
      domain: "arch-niri",
      sshKeyPath: "/home/user/.ssh/id_vm-agent",
    }),
  ]);
  assertEquals(endpoints.length, 1);
  assertEquals(endpoints[0], {
    key: "agora.home:22:otk-lxc:agora",
    node: "agora",
    managementHost: "agora.home",
    managementSshUser: "otk-lxc",
    managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
    managementKnownHosts: "/home/user/.ssh/known_hosts",
    useSudo: true,
  });
});

Deno.test("inferDefaultGuestSshCredentials reuses guest sshKeyPath and knownHosts from existing targets", () => {
  const creds = inferDefaultGuestSshCredentials([
    makeTarget("otk-dev", "libvirt-local", {
      sshKeyPath: "/home/user/.ssh/id_vm-agent",
    }),
    makeTarget("lan-box", "ssh-target", {
      host: "10.4.10.20",
      knownHosts: "/home/user/.ssh/known_hosts",
    }),
  ]);
  assertEquals(creds, {
    sshKeyPath: "/home/user/.ssh/id_vm-agent",
    knownHosts: "/home/user/.ssh/known_hosts",
  });
});

Deno.test("parseQmListOutput, parseQmConfigOutput, parseQgaNetworkInterfacesIpv4, and isWindowsOsType parse real PVE 9 outputs", () => {
  const list = parseQmListOutput(`
      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID
       815 windows-test         running    8192              64.00 12345
       820 linux-build          running    4096              32.00 12346
       900 win11-tpl            stopped    4096              64.00 0
  `);
  assertEquals(list, [
    { vmid: 815, name: "windows-test", status: "running" },
    { vmid: 820, name: "linux-build", status: "running" },
    { vmid: 900, name: "win11-tpl", status: "stopped" },
  ]);

  const cfg = parseQmConfigOutput(`
#Windows%2011%20test%20VM
agent: 1,fstrim_cloned_disks=1
cores: 4
memory: 8192
net0: virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1
ostype: win11

[snap1]
ostype: l26
net0: virtio=00:11:22:33:44:55,bridge=vmbr0
template: 1
`);
  assertEquals(cfg.template, false);
  assertEquals(cfg.ostype, "win11");
  assertEquals(cfg.agentEnabled, true);
  assertEquals(cfg.macAddress, "bc:24:11:aa:bb:cc");
  assertEquals(cfg.description, "Windows 11 test VM");

  const ip = parseQgaNetworkInterfacesIpv4(
    JSON.stringify([
      {
        name: "Loopback Pseudo-Interface 1",
        "hardware-address": "",
        "ip-addresses": [
          { "ip-address": "127.0.0.1", "ip-address-type": "ipv4", prefix: 8 },
        ],
      },
      {
        name: "vEthernet",
        "hardware-address": "00:15:5d:01:02:03",
        "ip-addresses": [
          { "ip-address": "172.20.0.1", "ip-address-type": "ipv4", prefix: 20 },
        ],
      },
      {
        name: "Ethernet",
        "hardware-address": "BC-24-11-AA-BB-CC",
        "ip-addresses": [
          { "ip-address": "fe80::1", "ip-address-type": "ipv6", prefix: 64 },
          {
            "ip-address": "10.4.10.165",
            "ip-address-type": "ipv4",
            prefix: 24,
          },
        ],
      },
    ]),
    "bc:24:11:aa:bb:cc",
  );
  assertEquals(ip, "10.4.10.165");

  const wrappedIp = parseQgaNetworkInterfacesIpv4(
    JSON.stringify({
      result: [
        {
          name: "eth0",
          "hardware-address": "52:54:00:aa:bb:cc",
          "ip-addresses": [
            {
              "ip-address": "169.254.1.5",
              "ip-address-type": "ipv4",
              prefix: 16,
            },
            {
              "ip-address": "10.4.10.170",
              "ip-address-type": "ipv4",
              prefix: 24,
            },
          ],
        },
      ],
    }),
  );
  assertEquals(wrappedIp, "10.4.10.170");

  assertEquals(isWindowsOsType("win11"), true);
  assertEquals(isWindowsOsType("win10"), true);
  assertEquals(isWindowsOsType("w2k22"), true);
  assertEquals(isWindowsOsType("l26"), false);
  assertEquals(isWindowsOsType(undefined), false);
});

Deno.test("SshTargetProvider.discover discovers running Windows & Linux Proxmox QEMU VMs and survives partial failures", async () => {
  const qm: QmRunner = (endpoint, args) => {
    if (endpoint.node === "dead-node") {
      return Promise.reject(new Error("Connection refused"));
    }
    if (args[0] === "list") {
      return Promise.resolve({
        code: 0,
        stdout: [
          "VMID NAME STATUS MEM(MB) BOOTDISK(GB) PID",
          "815 windows-test running 8192 64.00 1001",
          "820 linux-ci running 4096 32.00 1002",
          "821 broken-qga running 4096 32.00 1003",
          "822 stopped-win stopped 4096 64.00 0",
          "823 tpl-vm running 2048 16.00 1004",
          "824 otk-f-abcdef12 running 2048 16.00 1005",
        ].join("\n"),
        stderr: "",
      });
    }
    if (args[0] === "config") {
      const vmid = args[1];
      if (vmid === "815") {
        return Promise.resolve({
          code: 0,
          stdout: [
            "agent: 1,fstrim_cloned_disks=1",
            "net0: virtio=BC:24:11:AA:BB:CC,bridge=vmbr0",
            "ostype: win11",
          ].join("\n"),
          stderr: "",
        });
      }
      if (vmid === "820") {
        return Promise.resolve({
          code: 0,
          stdout: [
            "agent: enabled=1",
            "net0: virtio=BC:24:11:11:22:33,bridge=vmbr0",
            "ostype: l26",
          ].join("\n"),
          stderr: "",
        });
      }
      if (vmid === "821") {
        return Promise.resolve({
          code: 0,
          stdout:
            "agent: 1\nnet0: virtio=BC:24:11:44:55:66,bridge=vmbr0\nostype: l26\n",
          stderr: "",
        });
      }
      if (vmid === "823") {
        return Promise.resolve({
          code: 0,
          stdout: "agent: 1\ntemplate: 1\nostype: l26\n",
          stderr: "",
        });
      }
    }
    if (args[0] === "guest" && args[1] === "cmd") {
      const vmid = args[2];
      if (vmid === "815") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([
            {
              name: "Ethernet",
              "hardware-address": "bc:24:11:aa:bb:cc",
              "ip-addresses": [
                {
                  "ip-address": "10.4.10.165",
                  "ip-address-type": "ipv4",
                  prefix: 24,
                },
              ],
            },
          ]),
          stderr: "",
        });
      }
      if (vmid === "820") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([
            {
              name: "eth0",
              "hardware-address": "bc:24:11:11:22:33",
              "ip-addresses": [
                {
                  "ip-address": "10.4.10.166",
                  "ip-address-type": "ipv4",
                  prefix: 24,
                },
              ],
            },
          ]),
          stderr: "",
        });
      }
      if (vmid === "821") {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "QEMU guest agent is not running",
        });
      }
    }
    return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
  };

  const provider = createSshTargetProvider({ qm });
  const presets = await provider.discover({
    existingTargets: [
      makeTarget("agora-debian13-pool", "proxmox-lxc", {
        node: "agora",
        managementTransport: "ssh",
        managementHost: "agora.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      }, "pool"),
      makeTarget("dead-pool", "proxmox-lxc", {
        node: "dead-node",
        managementTransport: "ssh",
        managementHost: "dead.home",
        managementSshUser: "otk-lxc",
        managementSshKeyPath: "/home/user/.ssh/agora_ed25519",
      }, "pool"),
      makeTarget("ark-vm", "libvirt-local", {
        sshKeyPath: "/home/user/.ssh/id_vm-agent",
        knownHosts: "/home/user/.ssh/known_hosts",
      }),
    ],
  });

  assertEquals(presets, [
    {
      id: "linux-ci-820",
      label: "linux-ci (VM 820)",
      detail: "running - l26 - 10.4.10.166 - agora",
      mode: "static",
      config: {
        host: "10.4.10.166",
        sshUser: "tester",
        workspace: "/home/tester/work",
        sshKeyPath: "/home/user/.ssh/id_vm-agent",
        knownHosts: "/home/user/.ssh/known_hosts",
        platform: "linux",
      },
      capabilities: {},
    },
    {
      id: "windows-test-815",
      label: "windows-test (VM 815)",
      detail: "running - win11 - 10.4.10.165 - agora",
      mode: "static",
      config: {
        host: "10.4.10.165",
        sshUser: "tester",
        workspace: "C:/Users/tester/work",
        sshKeyPath: "/home/user/.ssh/id_vm-agent",
        knownHosts: "/home/user/.ssh/known_hosts",
        platform: "windows",
      },
      capabilities: {},
    },
  ]);
});
