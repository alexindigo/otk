// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { TargetDiscoverOptions, TargetPreset } from "@otk/target-contract";
import { isAbsolute, join } from "@std/path";
import {
  type LibvirtUri,
  validateLibvirtDomainName,
  validateLibvirtPoolConfig,
  validateLibvirtTargetConfig,
} from "./config.ts";
import {
  defaultVirshRunner,
  virshDomainState,
  virshListDomains,
  type VirshRunner,
} from "./virsh.ts";

const MANIFEST_LIMIT = 64 * 1024;
const VIRSH_TIMEOUT_MS = 5000;
const OWN_DOMAIN = /^otk-f-[a-f0-9]{8,32}$/;

type DiscoveryFileInfo = Pick<
  Deno.FileInfo,
  "isDirectory" | "isFile" | "isSymlink" | "size"
>;

export interface LibvirtDiscoveryPorts {
  readonly home?: string;
  readonly readDir?: (path: string) => AsyncIterable<Deno.DirEntry>;
  readonly stat?: (path: string) => Promise<DiscoveryFileInfo>;
  readonly readTextFile?: (
    path: string,
    options?: Deno.ReadFileOptions,
  ) => Promise<string>;
}

type DiscoveryFiles = Required<Omit<LibvirtDiscoveryPorts, "home">>;

async function stat(
  files: DiscoveryFiles,
  path: string,
): Promise<DiscoveryFileInfo | undefined> {
  return await files.stat(path).catch(() => undefined);
}

async function* directories(
  files: DiscoveryFiles,
  path: string,
  signal?: AbortSignal,
): AsyncIterable<string> {
  const info = await stat(files, path);
  if (!info?.isDirectory || info.isSymlink) return;
  try {
    for await (const entry of files.readDir(path)) {
      signal?.throwIfAborted();
      if (entry.isDirectory && !entry.isSymlink) yield entry.name;
    }
  } catch {
    signal?.throwIfAborted();
  }
}

async function isDirectoryBase(
  files: DiscoveryFiles,
  baseDir: string,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const base = await stat(files, baseDir);
  if (!base?.isDirectory || base.isSymlink) return false;
  const manifest = join(baseDir, "base-manifest.json");
  const [marker, domain] = await Promise.all([
    stat(files, manifest),
    stat(files, join(baseDir, "domain.xml")),
  ]);
  if (
    !domain?.isFile || domain.isSymlink || !marker?.isFile ||
    marker.isSymlink ||
    marker.size > MANIFEST_LIMIT
  ) return false;
  try {
    const text = await files.readTextFile(manifest, { signal });
    if (new TextEncoder().encode(text).length > MANIFEST_LIMIT) return false;
    const value = parseJson<Record<string, unknown> | null>(text);
    return value?.schema === 1 && value.kind === "ark-directory-base" &&
      value.name === name;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function poolPreset(
  home: string,
  project: string,
  name: string,
  baseDir: string,
  connection: Readonly<Record<string, unknown>>,
): TargetPreset | undefined {
  try {
    return {
      id: slug(`ark-${name}-pool`),
      label: `${name} (Pool)`,
      detail: `uvm-fork pool - ${project}/${name}`,
      mode: "pool",
      config: validateLibvirtPoolConfig({
        ...connection,
        uri: "qemu:///session",
        baseDomain: baseDir,
        cloneStrategy: "uvm-fork",
        storageDir: join(home, "vms", "forks"),
        maxInstances: 4,
        maxTtlHours: 24,
      }),
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
    };
  } catch {
    return undefined;
  }
}

async function discoverPools(
  files: DiscoveryFiles,
  home: string,
  connection: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<TargetPreset[]> {
  const info = await stat(files, home);
  if (!info?.isDirectory || info.isSymlink) return [];
  const root = join(home, "vms");
  const presets: TargetPreset[] = [];
  for await (const project of directories(files, root, signal)) {
    const projectDir = join(root, project);
    const info = await stat(files, projectDir);
    if (!info?.isDirectory || info.isSymlink) continue;
    const bases = join(projectDir, "bases");
    for await (const name of directories(files, bases, signal)) {
      const baseDir = join(bases, name);
      if (!await isDirectoryBase(files, baseDir, name, signal)) continue;
      const preset = poolPreset(home, project, name, baseDir, connection);
      if (preset) presets.push(preset);
    }
  }
  return presets;
}

function domainPreset(
  uri: LibvirtUri,
  domain: string,
  connection: Readonly<Record<string, unknown>>,
): TargetPreset | undefined {
  if (OWN_DOMAIN.test(domain)) return;
  try {
    validateLibvirtDomainName(domain, "domain");
    const id = slug(domain);
    return {
      id: !id || id.startsWith("f-") ? `vm-${id || "domain"}` : id,
      label: `${domain} (VM)`,
      mode: "static",
      config: validateLibvirtTargetConfig({ ...connection, uri, domain }),
      capabilities: { lifecycle: { start: true } },
    };
  } catch {
    return undefined;
  }
}

async function discoverDomains(
  virsh: VirshRunner,
  uri: LibvirtUri,
  connection: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<TargetPreset[]> {
  const deadline = AbortSignal.timeout(VIRSH_TIMEOUT_MS);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let domains: string[];
  try {
    domains = await virshListDomains(virsh, uri, active);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
  const presets: TargetPreset[] = [];
  for (const domain of domains) {
    signal?.throwIfAborted();
    const preset = domainPreset(uri, domain, connection);
    if (!preset) continue;
    let state = "unknown";
    try {
      if (!active.aborted) {
        state = (await virshDomainState(virsh, uri, domain, active)).state;
      }
    } catch {
      signal?.throwIfAborted();
    }
    presets.push({ ...preset, detail: `${state} - ${uri}` });
  }
  return presets;
}

function comparePresets(left: TargetPreset, right: TargetPreset): number {
  // VM state changes independently of identity; tied VM names keep URI order.
  return left.label.localeCompare(right.label);
}

function uniquePresetIDs(presets: readonly TargetPreset[]): TargetPreset[] {
  const ids = new Set<string>();
  return presets.map((preset) => {
    let id = preset.id.slice(0, 64);
    for (let count = 2; ids.has(id); count++) {
      const suffix = `-${count}`;
      id = `${preset.id.slice(0, 64 - suffix.length)}${suffix}`;
    }
    ids.add(id);
    return { ...preset, id };
  });
}

export async function discoverLibvirtPresets(
  ports: LibvirtDiscoveryPorts & { readonly virsh?: VirshRunner } = {},
  options?: TargetDiscoverOptions,
): Promise<readonly TargetPreset[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const home = ports.home ?? Deno.env.get("HOME");
  if (!home || !isAbsolute(home)) return [];
  const files: DiscoveryFiles = {
    readDir: ports.readDir ?? Deno.readDir,
    stat: ports.stat ?? Deno.lstat,
    readTextFile: ports.readTextFile ?? Deno.readTextFile,
  };
  const sshKeyPath = join(home, ".ssh", "id_vm-agent");
  const homeInfo = await stat(files, home);
  const sshDir = homeInfo?.isDirectory && !homeInfo.isSymlink
    ? await stat(files, join(home, ".ssh"))
    : undefined;
  const key = sshDir?.isDirectory && !sshDir.isSymlink
    ? await stat(files, sshKeyPath)
    : undefined;
  const connection = {
    sshUser: "tester",
    workspace: "/home/tester/work",
    ...(key?.isFile && !key.isSymlink ? { sshKeyPath } : {}),
  };
  const virsh = ports.virsh ?? defaultVirshRunner;
  const [pools, session, system] = await Promise.all([
    discoverPools(files, home, connection, signal),
    discoverDomains(virsh, "qemu:///session", connection, signal),
    discoverDomains(virsh, "qemu:///system", connection, signal),
  ]);
  signal?.throwIfAborted();
  return uniquePresetIDs([
    ...pools.sort(comparePresets),
    ...[...session, ...system].sort(comparePresets),
  ]);
}
