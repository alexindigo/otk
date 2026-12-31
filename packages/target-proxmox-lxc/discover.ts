// SPDX-License-Identifier: LGPL-3.0-only
import type {
  TargetDiscoverOptions,
  TargetPreset,
  TargetRecord,
} from "@otk/target-contract";
import { validateWorkspacePath } from "@otk/target-ssh-core";
import {
  extractManagementConfig,
  parseOtkDescription,
  parseOtkTags,
  type ProxmoxManagementConfig,
  publicProxmoxLxcConfig,
  validateNodeName,
} from "./config.ts";
import type {
  ProxmoxContainerConfig,
  ProxmoxContainerSummary,
  ProxmoxManager,
} from "./manager.ts";

const DISCOVERY_CONCURRENCY = 4;
const DISCOVERY_ENDPOINT_TIMEOUT_MS = 15_000;
const STORAGE_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_LXC_WORKSPACE = "/root/work";
const DEFAULT_POOL_CTID_MIN = 9001;
const DEFAULT_POOL_CTID_MAX = 9099;
const DEFAULT_POOL_STORAGE = "local-lvm";
const DEFAULT_POOL_MAX_INSTANCES = 4;
const DEFAULT_POOL_MAX_TTL_HOURS = 24;

export interface ProxmoxLxcDiscoveryEndpoint {
  readonly key: string;
  readonly node: string;
  readonly management: ProxmoxManagementConfig;
  readonly workspace?: string;
  readonly guestSsh?: {
    readonly guestPort?: number;
    readonly guestSshUser: string;
    readonly guestSshKeyPath: string;
  };
}

function optionalWorkspace(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = typeof config.workspace === "string"
    ? config.workspace.trim()
    : "";
  if (!raw) return undefined;
  try {
    return validateWorkspacePath(raw);
  } catch {
    return undefined;
  }
}

function isRootOwnedPath(path: string): boolean {
  return path === "/root" || path.startsWith("/root/");
}

/** Choose a writable default workspace for a discovered LXC preset based on transport and guest SSH user. */
export function resolveDiscoveredLxcWorkspace(
  guestTransport: "pct-exec" | "ssh",
  guestSshUser?: string,
  existingWorkspace?: string,
): string {
  if (guestTransport === "pct-exec" || guestSshUser === "root") {
    return DEFAULT_LXC_WORKSPACE;
  }
  if (existingWorkspace && !isRootOwnedPath(existingWorkspace)) {
    return existingWorkspace;
  }
  const user = guestSshUser?.trim() || "tester";
  return `/home/${user}/work`;
}

function optionalGuestSsh(
  config: Readonly<Record<string, unknown>>,
): ProxmoxLxcDiscoveryEndpoint["guestSsh"] {
  const guestSshUser = typeof config.guestSshUser === "string"
    ? config.guestSshUser.trim()
    : "";
  const guestSshKeyPath = typeof config.guestSshKeyPath === "string"
    ? config.guestSshKeyPath.trim()
    : "";
  if (!guestSshUser || !guestSshKeyPath) return undefined;
  const rawPort = config.guestPort;
  const guestPort = typeof rawPort === "number" &&
      Number.isInteger(rawPort) &&
      rawPort >= 1 &&
      rawPort <= 65535 &&
      rawPort !== 22
    ? rawPort
    : undefined;
  return {
    guestSshUser,
    guestSshKeyPath,
    ...(guestPort !== undefined ? { guestPort } : {}),
  };
}

/** Extract deduplicated Proxmox VE management endpoints from existing configured targets. */
export function extractProxmoxLxcEndpoints(
  existingTargets?: readonly TargetRecord[],
): ProxmoxLxcDiscoveryEndpoint[] {
  if (!existingTargets || existingTargets.length === 0) return [];
  const byKey = new Map<string, ProxmoxLxcDiscoveryEndpoint>();

  for (const target of existingTargets) {
    if (target.provider !== "proxmox-lxc") continue;
    const rawNode = typeof target.config.node === "string"
      ? target.config.node
      : "";
    if (!rawNode.trim()) continue;
    let node: string;
    let management: ProxmoxManagementConfig;
    try {
      node = validateNodeName(rawNode);
      management = extractManagementConfig(target.config);
    } catch {
      continue;
    }

    const key = management.managementTransport === "ssh"
      ? `ssh:${node.toLowerCase()}:${management.managementHost.toLowerCase()}:${
        management.managementPort ?? 22
      }:${management.managementSshUser}`
      : `api:${node.toLowerCase()}:${management.apiUrl.toLowerCase()}`;

    const guestSsh = optionalGuestSsh(target.config);
    const workspace = optionalWorkspace(target.config);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        node,
        management,
        ...(workspace ? { workspace } : {}),
        ...(guestSsh ? { guestSsh } : {}),
      });
    } else {
      const nextGuestSsh = existing.guestSsh ?? guestSsh;
      const nextWorkspace = existing.workspace &&
          !isRootOwnedPath(existing.workspace)
        ? existing.workspace
        : workspace && !isRootOwnedPath(workspace)
        ? workspace
        : existing.workspace ?? workspace;
      if (
        nextGuestSsh !== existing.guestSsh ||
        nextWorkspace !== existing.workspace
      ) {
        byKey.set(key, {
          ...existing,
          ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
          ...(nextGuestSsh ? { guestSsh: nextGuestSsh } : {}),
        });
      }
    }
  }

  return [...byKey.values()];
}

/** Extract storage name from a Proxmox `rootfs` string (e.g. `local-lvm:base-9000-disk-0,size=16G`). */
export function extractRootfsStorage(rootfs?: string): string {
  if (!rootfs) return DEFAULT_POOL_STORAGE;
  const colon = rootfs.indexOf(":");
  if (colon <= 0) return DEFAULT_POOL_STORAGE;
  const candidate = rootfs.slice(0, colon).trim();
  return STORAGE_PATTERN.test(candidate) ? candidate : DEFAULT_POOL_STORAGE;
}

/** Return true iff an LXC container is an ephemeral OTK-managed fork that should be omitted from discovery. */
export function isEphemeralOtkContainer(
  summary: ProxmoxContainerSummary,
  config?: ProxmoxContainerConfig,
): boolean {
  if (summary.name && /^otk-f-/i.test(summary.name.trim())) return true;
  if (parseOtkDescription(config?.description) !== undefined) return true;
  if (config?.description && /\botk-managed\s*=/i.test(config.description)) {
    return true;
  }
  const tags = parseOtkTags(config?.tags ?? summary.tags);
  if (tags.some((tag) => tag.startsWith("otk-install-"))) return true;
  return false;
}

/** Return true iff a Proxmox container config represents an LXC template (`template: 1`). */
export function isProxmoxTemplateConfig(
  config?: ProxmoxContainerConfig,
): boolean {
  return config?.raw?.template === "1";
}

function sanitizePresetId(raw: string, fallback: string): string {
  let slug = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (!slug || slug.startsWith("f-")) {
    slug = slug ? `${fallback}-${slug}` : fallback;
  }
  return slug.slice(0, 64);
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

async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

function buildPresetForContainer(
  endpoint: ProxmoxLxcDiscoveryEndpoint,
  summary: ProxmoxContainerSummary,
  config: ProxmoxContainerConfig,
): TargetPreset | undefined {
  // Never propagate secrets such as apiTokenRef into discovery preset configs.
  const publicMgmt = publicProxmoxLxcConfig(
    endpoint.management as unknown as Record<string, unknown>,
  );
  const guestTransport = endpoint.management.managementTransport === "ssh"
    ? "pct-exec"
    : "ssh";
  const guestSshUser = guestTransport === "ssh"
    ? endpoint.guestSsh?.guestSshUser ?? "tester"
    : undefined;
  const workspace = resolveDiscoveredLxcWorkspace(
    guestTransport,
    guestSshUser,
    endpoint.workspace,
  );
  const guestFields = guestTransport === "ssh"
    ? {
      guestSshUser: guestSshUser!,
      ...(endpoint.guestSsh?.guestSshKeyPath
        ? { guestSshKeyPath: endpoint.guestSsh.guestSshKeyPath }
        : {}),
      ...(endpoint.guestSsh?.guestPort !== undefined
        ? { guestPort: endpoint.guestSsh.guestPort }
        : {}),
    }
    : {};
  const capabilities = {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  } as const;
  const displayName = summary.name?.trim() || `ct-${summary.ctid}`;

  if (isProxmoxTemplateConfig(config)) {
    // Match pool.fork's strict unprivileged requirement: never offer privileged templates as pools.
    if (!config.unprivileged) return undefined;
    const id = sanitizePresetId(
      summary.name
        ? `ct-${summary.ctid}-${summary.name}-pool`
        : `ct-${summary.ctid}-pool`,
      `ct-${summary.ctid}-pool`,
    );
    const storage = extractRootfsStorage(config.raw?.rootfs);
    return {
      id,
      label: summary.name
        ? `${displayName} (CT ${summary.ctid} Pool)`
        : `CT ${summary.ctid} Pool`,
      detail: `template pool - CT ${summary.ctid} on ${endpoint.node}`,
      mode: "pool",
      config: {
        node: endpoint.node,
        ...publicMgmt,
        guestTransport,
        workspace,
        templateCtid: summary.ctid,
        ctidMin: DEFAULT_POOL_CTID_MIN,
        ctidMax: DEFAULT_POOL_CTID_MAX,
        cloneMode: "full",
        storage,
        maxInstances: DEFAULT_POOL_MAX_INSTANCES,
        maxTtlHours: DEFAULT_POOL_MAX_TTL_HOURS,
        ...guestFields,
      },
      capabilities,
    };
  }

  const id = sanitizePresetId(
    summary.name ? `ct-${summary.ctid}-${summary.name}` : `ct-${summary.ctid}`,
    `ct-${summary.ctid}`,
  );
  return {
    id,
    label: summary.name
      ? `${displayName} (CT ${summary.ctid})`
      : `CT ${summary.ctid}`,
    detail:
      `${summary.status} - CT ${summary.ctid} on ${endpoint.node} - ${workspace}`,
    mode: "static",
    config: {
      node: endpoint.node,
      ...publicMgmt,
      guestTransport,
      workspace,
      ctid: summary.ctid,
      ...guestFields,
    },
    capabilities,
  };
}

function comparePresets(left: TargetPreset, right: TargetPreset): number {
  return left.label.localeCompare(right.label);
}

/** Discover static LXC containers and template pools across configured Proxmox VE endpoints. */
export async function discoverProxmoxLxcPresets(
  managerFor: (
    node: string,
    mgmt: ProxmoxManagementConfig,
  ) => ProxmoxManager,
  options?: TargetDiscoverOptions,
): Promise<readonly TargetPreset[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const endpoints = extractProxmoxLxcEndpoints(options?.existingTargets);
  if (endpoints.length === 0) return [];

  const poolPresets: TargetPreset[] = [];
  const staticPresets: TargetPreset[] = [];

  await Promise.all(
    endpoints.map(async (endpoint) => {
      const deadline = AbortSignal.timeout(DISCOVERY_ENDPOINT_TIMEOUT_MS);
      const activeSignal = signal
        ? AbortSignal.any([signal, deadline])
        : deadline;
      let containers: readonly ProxmoxContainerSummary[];
      const manager = managerFor(endpoint.node, endpoint.management);
      try {
        containers = await manager.listContainers(activeSignal);
      } catch {
        signal?.throwIfAborted();
        return;
      }

      const inspected = await runBounded(
        containers,
        DISCOVERY_CONCURRENCY,
        async (summary) => {
          signal?.throwIfAborted();
          if (summary.name && /^otk-f-/i.test(summary.name.trim())) {
            return undefined;
          }
          let config: ProxmoxContainerConfig;
          try {
            const lookup = await manager.getConfig(summary.ctid, activeSignal);
            if (lookup.notFound || !lookup.config) return undefined;
            config = lookup.config;
          } catch {
            signal?.throwIfAborted();
            return undefined;
          }
          if (isEphemeralOtkContainer(summary, config)) return undefined;
          return buildPresetForContainer(endpoint, summary, config);
        },
      );

      for (const preset of inspected) {
        if (!preset) continue;
        if (preset.mode === "pool") poolPresets.push(preset);
        else staticPresets.push(preset);
      }
    }),
  );

  signal?.throwIfAborted();
  return uniquePresetIDs([
    ...poolPresets.sort(comparePresets),
    ...staticPresets.sort(comparePresets),
  ]);
}
