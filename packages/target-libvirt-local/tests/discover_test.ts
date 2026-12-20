// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { basename, dirname } from "@std/path";
import {
  createLibvirtLocalProvider,
  discoverLibvirtPresets,
  type LibvirtDiscoveryPorts,
  type VirshRunner,
} from "../mod.ts";

const home = "/home/tester";

function fixtureFiles() {
  const entries = new Map<string, Deno.DirEntry & { size: number }>();
  const contents = new Map<string, string>();
  const reads: string[] = [];
  const inspected: string[] = [];
  function directory(path: string, isSymlink = false) {
    entries.set(path, {
      name: basename(path),
      isDirectory: !isSymlink,
      isFile: false,
      isSymlink,
      size: 0,
    });
  }
  function file(path: string, text: string, isSymlink = false) {
    entries.set(path, {
      name: basename(path),
      isDirectory: false,
      isFile: !isSymlink,
      isSymlink,
      size: new TextEncoder().encode(text).length,
    });
    contents.set(path, text);
  }
  directory(home);
  directory(`${home}/vms`);
  function base(
    project: string,
    name: string,
    options: { manifest?: string; link?: boolean; xmlLink?: boolean } = {},
  ) {
    const projectDir = `${home}/vms/${project}`;
    const root = `${projectDir}/bases`;
    const path = `${root}/${name}`;
    directory(projectDir);
    directory(root);
    directory(path, options.link);
    file(`${path}/domain.xml`, "<domain/>", options.xmlLink);
    file(
      `${path}/base-manifest.json`,
      options.manifest ??
        JSON.stringify({ schema: 1, kind: "ark-directory-base", name }),
    );
    file(`${path}/disk.qcow2`, "must never be read");
    return path;
  }
  const ports: LibvirtDiscoveryPorts = {
    home,
    async *readDir(path) {
      inspected.push(path);
      for (const [child, info] of entries) {
        if (dirname(child) === path) yield info;
      }
    },
    stat(path) {
      inspected.push(path);
      const info = entries.get(path);
      return info
        ? Promise.resolve(info)
        : Promise.reject(new Error("missing"));
    },
    readTextFile(path) {
      reads.push(path);
      const text = contents.get(path);
      return text === undefined
        ? Promise.reject(new Error("missing"))
        : Promise.resolve(text);
    },
  };
  return { ports, base, directory, file, reads, inspected };
}

function virshFixture() {
  const calls: string[][] = [];
  const virsh: VirshRunner = (args, options) => {
    assert(options?.signal instanceof AbortSignal);
    calls.push([...args]);
    const [, uri, command, , domain] = args;
    if (command === "list" && uri === "qemu:///system") {
      return Promise.resolve({ code: 1, stdout: "", stderr: "missing socket" });
    }
    const stdout = command === "list"
      ? "otk-f-3ad8e60a15c2\nbad domain\nzeta\nf-lab\n"
      : domain === "zeta"
      ? "running"
      : "shut off";
    return Promise.resolve({ code: 0, stdout, stderr: "" });
  };
  return { virsh, calls };
}

Deno.test("libvirt discovery only reads valid base markers and lists eligible static VMs", async () => {
  const fs = fixtureFiles();
  const first = fs.base("a", "demo-base");
  fs.base("b", "demo-base");
  fs.base("invalid", "wrong-kind", {
    manifest: JSON.stringify({ schema: 1, kind: "old", name: "wrong-kind" }),
  });
  fs.base("invalid", "wrong-schema", {
    manifest: JSON.stringify({
      schema: 2,
      kind: "ark-directory-base",
      name: "wrong-schema",
    }),
  });
  fs.base("invalid", "wrong-name", {
    manifest: JSON.stringify({
      schema: 1,
      kind: "ark-directory-base",
      name: "copied-base",
    }),
  });
  const large = fs.base("invalid", "oversized", {
    manifest: " ".repeat(65537),
  });
  const baseLink = fs.base("invalid", "linked-base", { link: true });
  const xmlLink = fs.base("invalid", "linked-xml", { xmlLink: true });
  const markerLink = fs.base("invalid", "linked-marker");
  fs.file(`${markerLink}/base-manifest.json`, "link", true);
  fs.base("linked-project", "hidden");
  fs.directory(`${home}/vms/linked-project`, true);
  fs.base("linked-bases-dir", "hidden");
  fs.directory(`${home}/vms/linked-bases-dir/bases`, true);
  fs.directory(`${home}/.ssh`);
  fs.file(`${home}/.ssh/id_vm-agent`, "must never be read");
  const { virsh, calls } = virshFixture();
  const presets = await createLibvirtLocalProvider({ ...fs.ports, virsh })
    .discover();
  assertEquals(
    presets.map(({ id, label, detail, mode }) => ({ id, label, detail, mode })),
    [
      {
        id: "ark-demo-base-pool",
        label: "demo-base (Pool)",
        detail: "uvm-fork pool - a/demo-base",
        mode: "pool",
      },
      {
        id: "ark-demo-base-pool-2",
        label: "demo-base (Pool)",
        detail: "uvm-fork pool - b/demo-base",
        mode: "pool",
      },
      {
        id: "vm-f-lab",
        label: "f-lab (VM)",
        detail: "stopped - qemu:///session",
        mode: "static",
      },
      {
        id: "zeta",
        label: "zeta (VM)",
        detail: "running - qemu:///session",
        mode: "static",
      },
    ],
  );
  assertEquals(presets[0].config, {
    uri: "qemu:///session",
    baseDomain: first,
    cloneStrategy: "uvm-fork",
    storageDir: `${home}/vms/forks`,
    maxInstances: 4,
    maxTtlHours: 24,
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: `${home}/.ssh/id_vm-agent`,
  });
  assertEquals(presets[0].capabilities, {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  });
  assertEquals(presets[3].capabilities, { lifecycle: { start: true } });
  assert(fs.reads.every((path) => path.endsWith("/base-manifest.json")));
  assert(fs.inspected.every((path) => !path.endsWith(".qcow2")));
  for (const path of [large, baseLink, xmlLink, markerLink]) {
    assert(!fs.reads.includes(`${path}/base-manifest.json`), path);
  }
  assertEquals(calls.filter((call) => call[2] === "list").length, 2);
  assertEquals(calls.filter((call) => call[2] === "domstate").length, 2);
});

Deno.test("libvirt discovery does no I/O for an invalid home or a cancelled request", async () => {
  const fs = fixtureFiles();
  const { virsh, calls } = virshFixture();
  assertEquals(
    await discoverLibvirtPresets({ ...fs.ports, home: "relative", virsh }),
    [],
  );
  await assertRejects(
    () =>
      discoverLibvirtPresets({ ...fs.ports, virsh }, {
        signal: AbortSignal.abort(new DOMException("Cancelled", "AbortError")),
      }),
    DOMException,
    "Cancelled",
  );
  assertEquals(fs.inspected, []);
  assertEquals(calls, []);
});
