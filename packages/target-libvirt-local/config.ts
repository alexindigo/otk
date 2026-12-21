// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, normalize, relative } from "@std/path";
import {
  TargetError,
  type TargetProviderDescriptor,
} from "@otk/target-contract";
import {
  validateSshHost,
  validateSshUser,
  validateWorkspacePath,
} from "@otk/target-ssh-core";

export type LibvirtUri = "qemu:///session" | "qemu:///system";
export type LibvirtCloneStrategy = "virt-clone" | "uvm-fork";

export const LIBVIRT_PUBLIC_CONFIG_KEYS = [
  "uri",
  "domain",
  "domainUuid",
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
] as const;

export const LIBVIRT_LOCAL_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "libvirt-local",
  label: "Libvirt VM (Local / LAN)",
  description:
    "Local or LAN KVM/QEMU virtual machine and ephemeral clone pool managed via virsh and hardened SSH.",
  modes: ["static", "pool"],
  fields: [
    {
      key: "uri",
      title: "Libvirt URI",
      description:
        "Choose user-session or system libvirt connection (never raw qemu+ssh:// URIs).",
      type: "string",
      required: true,
      default: "qemu:///session",
      options: [
        { value: "qemu:///session", label: "User session (qemu:///session)" },
        { value: "qemu:///system", label: "System libvirt (qemu:///system)" },
      ],
    },
    {
      key: "domain",
      title: "VM domain",
      type: "string",
      required: true,
      placeholder: "arch-iput",
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "baseDomain",
      title: "Base VM domain",
      description:
        "Shut-off base libvirt domain (or directory base path for uvm-fork) to clone for each fork.",
      type: "string",
      required: true,
      placeholder: "arch-base",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "cloneStrategy",
      title: "Clone strategy",
      description:
        "Cloning tool used to create tracked disk overlays under the storage directory.",
      type: "string",
      required: true,
      default: "virt-clone",
      options: [
        { value: "virt-clone", label: "virt-clone" },
        { value: "uvm-fork", label: "uvm-fork" },
      ],
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "storageDir",
      title: "Overlay storage directory",
      description:
        "OTK-owned disk directory where cloned overlay disks are created and cleaned up.",
      type: "string",
      required: true,
      placeholder: "/var/lib/otk/libvirt-overlays",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "maxInstances",
      title: "Max concurrent forks",
      type: "integer",
      minimum: 1,
      maximum: 64,
      default: 4,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "maxTtlHours",
      title: "Max fork TTL (hours)",
      type: "number",
      minimum: 0.25,
      maximum: 168,
      default: 24,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "sshUser",
      title: "SSH user",
      type: "string",
      required: true,
      default: "tester",
      placeholder: "tester",
    },
    {
      key: "workspace",
      title: "Guest workspace",
      type: "string",
      required: true,
      placeholder: "/home/tester/work",
    },
    {
      key: "host",
      title: "SSH host (optional)",
      type: "string",
      placeholder: "auto from virsh domifaddr",
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "port",
      title: "SSH port (optional)",
      type: "integer",
      minimum: 1,
      maximum: 65535,
    },
    {
      key: "sshKeyPath",
      title: "SSH key path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/id_ed25519",
    },
    {
      key: "knownHosts",
      title: "Known hosts path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/known_hosts",
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "hypervisorHost",
      title: "LAN hypervisor host (optional)",
      description:
        "When set, executes virsh on this LAN hypervisor over hardened SSH using a separate identity.",
      type: "string",
      placeholder: "ark.home",
    },
    {
      key: "hypervisorPort",
      title: "Hypervisor SSH port (optional)",
      type: "integer",
      minimum: 1,
      maximum: 65535,
    },
    {
      key: "hypervisorSshUser",
      title: "Hypervisor SSH user",
      type: "string",
      placeholder: "user",
    },
    {
      key: "hypervisorSshKeyPath",
      title: "Hypervisor SSH key path",
      type: "string",
      placeholder: "/home/user/.ssh/hypervisor_ed25519",
    },
    {
      key: "hypervisorKnownHosts",
      title: "Hypervisor known hosts path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/hypervisor_known_hosts",
    },
  ],
  supportedCapabilities: {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  },
};

/** Allowlist-driven public projection stripping any internal or unknown keys. */
export function publicLibvirtTargetConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of LIBVIRT_PUBLIC_CONFIG_KEYS) {
    const value = config[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export interface LibvirtHypervisorConfig {
  readonly hypervisorHost: string;
  readonly hypervisorPort?: number;
  readonly hypervisorSshUser: string;
  readonly hypervisorSshKeyPath: string;
  readonly hypervisorKnownHosts?: string;
}

export interface LibvirtTargetConfig extends Record<string, unknown> {
  readonly uri: LibvirtUri;
  readonly domain: string;
  readonly domainUuid?: string;
  readonly sshUser: string;
  readonly workspace: string;
  readonly host?: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
  readonly hypervisorHost?: string;
  readonly hypervisorPort?: number;
  readonly hypervisorSshUser?: string;
  readonly hypervisorSshKeyPath?: string;
  readonly hypervisorKnownHosts?: string;
}

export interface LibvirtPoolConfig extends Record<string, unknown> {
  readonly uri: LibvirtUri;
  readonly baseDomain: string;
  readonly cloneStrategy: LibvirtCloneStrategy;
  readonly storageDir: string;
  readonly maxInstances: number;
  readonly maxTtlHours: number;
  readonly sshUser: string;
  readonly workspace: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly hypervisorHost?: string;
  readonly hypervisorPort?: number;
  readonly hypervisorSshUser?: string;
  readonly hypervisorSshKeyPath?: string;
  readonly hypervisorKnownHosts?: string;
}

const SSH_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NUMERIC_ONLY_PATTERN = /^\d+$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function optionalNonEmptyString(
  raw: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const value = raw[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function validatePort(
  raw: Readonly<Record<string, unknown>>,
  field: string,
): number | undefined {
  const value = raw[field];
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`${field} must be an integer between 1 and 65535`);
  }
  return num !== 22 ? num : undefined;
}

function validateOptionalAbsolutePath(
  raw: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const value = optionalNonEmptyString(raw, field);
  if (value !== undefined && (!isAbsolute(value) || hasControlChars(value))) {
    throw new Error(`${field} must be an absolute path`);
  }
  return value;
}

/** Validate and normalize a canonical libvirt domain UUID. */
export function normalizeLibvirtUuid(value: string): string {
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid libvirt domain UUID "${value}"`);
  }
  return trimmed.toLowerCase();
}

/** Validate a libvirt domain name (rejecting numeric-only IDs that collide across boots). */
export function validateLibvirtDomainName(
  domain: string,
  field = "domain",
): string {
  if (
    !domain || !DOMAIN_PATTERN.test(domain) || NUMERIC_ONLY_PATTERN.test(domain)
  ) {
    throw new Error(`${field} must be a valid non-numeric libvirt domain name`);
  }
  return domain;
}

/** Validate an OTK-owned overlay storage directory (absolute, disk-backed, never `/` or `/tmp`). */
export function validateStorageDir(storageDir: string): string {
  if (!storageDir || hasControlChars(storageDir) || !isAbsolute(storageDir)) {
    throw new Error("storageDir must be an absolute disk-backed directory");
  }
  const normalized = normalize(storageDir).replace(/\/+$/, "") || "/";
  if (normalized === "/") {
    throw new Error("storageDir must not be the filesystem root");
  }
  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) {
    throw new Error("storageDir must be disk-backed, never under /tmp");
  }
  return normalized;
}

/** Return true iff `candidatePath` resides strictly inside `storageDir` (never equal, never escaping). */
export function isPathStrictlyInsideDir(
  storageDir: string,
  candidatePath: string,
): boolean {
  if (
    !candidatePath ||
    hasControlChars(candidatePath) ||
    !isAbsolute(candidatePath)
  ) {
    return false;
  }
  let base: string;
  try {
    base = validateStorageDir(storageDir);
  } catch {
    return false;
  }
  const normalized = normalize(candidatePath).replace(/\/+$/, "") || "/";
  if (normalized === base) return false;
  const rel = relative(base, normalized);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("../") ||
    isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/** Validate that `candidatePath` resides strictly inside `storageDir`, returning its normalized path. */
export function assertPathStrictlyInsideDir(
  storageDir: string,
  candidatePath: string,
): string {
  if (!isPathStrictlyInsideDir(storageDir, candidatePath)) {
    throw new TargetError(
      "unsafe_storage_path",
      "Refusing to touch disk path outside OTK pool storage directory",
      { status: 400 },
    );
  }
  return normalize(candidatePath).replace(/\/+$/, "");
}

function validateUri(raw: Readonly<Record<string, unknown>>): LibvirtUri {
  const uriRaw = optionalNonEmptyString(raw, "uri") ?? "qemu:///session";
  if (uriRaw !== "qemu:///session" && uriRaw !== "qemu:///system") {
    throw new Error(
      `Invalid libvirt URI "${uriRaw}"; expected "qemu:///session" or "qemu:///system"`,
    );
  }
  return uriRaw;
}

function validateHypervisorFields(
  raw: Readonly<Record<string, unknown>>,
): Partial<LibvirtHypervisorConfig> {
  const hypervisorHost = optionalNonEmptyString(raw, "hypervisorHost");
  const hypervisorPort = validatePort(raw, "hypervisorPort");
  const hypervisorSshUser = optionalNonEmptyString(raw, "hypervisorSshUser");
  const hypervisorSshKeyPath = validateOptionalAbsolutePath(
    raw,
    "hypervisorSshKeyPath",
  );
  const hypervisorKnownHosts = validateOptionalAbsolutePath(
    raw,
    "hypervisorKnownHosts",
  );

  if (!hypervisorHost) {
    if (
      hypervisorPort !== undefined ||
      hypervisorSshUser !== undefined ||
      hypervisorSshKeyPath !== undefined ||
      hypervisorKnownHosts !== undefined
    ) {
      throw new Error(
        "hypervisorHost is required when LAN hypervisor SSH settings are configured",
      );
    }
    return {};
  }

  validateSshHost(hypervisorHost);
  if (!hypervisorSshUser) {
    throw new Error(
      "hypervisorSshUser is required when hypervisorHost is configured",
    );
  }
  validateSshUser(hypervisorSshUser);
  if (!hypervisorSshKeyPath) {
    throw new Error(
      "hypervisorSshKeyPath is required when hypervisorHost is configured",
    );
  }

  return {
    hypervisorHost,
    ...(hypervisorPort !== undefined ? { hypervisorPort } : {}),
    hypervisorSshUser,
    hypervisorSshKeyPath,
    ...(hypervisorKnownHosts ? { hypervisorKnownHosts } : {}),
  };
}

/** Extract structured LAN hypervisor SSH settings if configured on a libvirt config. */
export function extractHypervisorConfig(
  cfg: Readonly<Record<string, unknown>>,
): LibvirtHypervisorConfig | undefined {
  const parsed = validateHypervisorFields(cfg);
  if (!parsed.hypervisorHost) return undefined;
  return parsed as LibvirtHypervisorConfig;
}

/** Validate and normalize a local or LAN static libvirt VM target configuration. */
export function validateLibvirtTargetConfig(
  raw: Readonly<Record<string, unknown>>,
): LibvirtTargetConfig {
  const uri = validateUri(raw);

  const domainRaw = optionalNonEmptyString(raw, "domain");
  if (!domainRaw) {
    throw new Error("domain must be a valid libvirt domain name");
  }
  const domain = validateLibvirtDomainName(domainRaw, "domain");

  const domainUuidRaw = optionalNonEmptyString(raw, "domainUuid");
  const domainUuid = domainUuidRaw
    ? normalizeLibvirtUuid(domainUuidRaw)
    : undefined;

  const sshUser = optionalNonEmptyString(raw, "sshUser") ?? "tester";
  if (!SSH_USER_PATTERN.test(sshUser)) {
    throw new Error(`Invalid sshUser "${sshUser}"`);
  }

  const workspaceRaw = optionalNonEmptyString(raw, "workspace");
  if (!workspaceRaw) {
    throw new Error("workspace must be an absolute path inside the guest");
  }
  const workspace = validateWorkspacePath(workspaceRaw);

  const host = optionalNonEmptyString(raw, "host");
  if (host) {
    validateSshHost(host);
  }

  const port = validatePort(raw, "port");
  const sshKeyPath = validateOptionalAbsolutePath(raw, "sshKeyPath");
  const knownHosts = validateOptionalAbsolutePath(raw, "knownHosts");
  const hypervisor = validateHypervisorFields(raw);

  return {
    uri,
    domain,
    ...(domainUuid ? { domainUuid } : {}),
    sshUser,
    workspace,
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
    ...hypervisor,
  };
}

/** Validate and normalize a local or LAN libvirt pool configuration. */
export function validateLibvirtPoolConfig(
  raw: Readonly<Record<string, unknown>>,
): LibvirtPoolConfig {
  const uri = validateUri(raw);

  const cloneStrategyRaw = optionalNonEmptyString(raw, "cloneStrategy") ??
    "virt-clone";
  if (cloneStrategyRaw !== "virt-clone" && cloneStrategyRaw !== "uvm-fork") {
    throw new Error(
      `Invalid cloneStrategy "${cloneStrategyRaw}"; expected "virt-clone" or "uvm-fork"`,
    );
  }
  const cloneStrategy: LibvirtCloneStrategy = cloneStrategyRaw;

  const baseDomainRaw = optionalNonEmptyString(raw, "baseDomain");
  if (!baseDomainRaw) {
    throw new Error("baseDomain is required for a libvirt pool");
  }
  let baseDomain: string;
  if (cloneStrategy === "uvm-fork" && isAbsolute(baseDomainRaw)) {
    if (hasControlChars(baseDomainRaw)) {
      throw new Error("baseDomain must not contain control characters");
    }
    baseDomain = normalize(baseDomainRaw).replace(/\/+$/, "") || "/";
    if (
      baseDomain === "/" || baseDomain === "/tmp" ||
      baseDomain.startsWith("/tmp/")
    ) {
      throw new Error("baseDomain directory must be a disk-backed base path");
    }
  } else {
    baseDomain = validateLibvirtDomainName(baseDomainRaw, "baseDomain");
  }

  const storageDirRaw = optionalNonEmptyString(raw, "storageDir");
  if (!storageDirRaw) {
    throw new Error("storageDir is required for a libvirt pool");
  }
  const storageDir = validateStorageDir(storageDirRaw);

  const maxInstancesRaw =
    raw.maxInstances === undefined || raw.maxInstances === ""
      ? 4
      : Number(raw.maxInstances);
  if (
    !Number.isInteger(maxInstancesRaw) || maxInstancesRaw < 1 ||
    maxInstancesRaw > 64
  ) {
    throw new Error("maxInstances must be an integer between 1 and 64");
  }

  const maxTtlHoursRaw = raw.maxTtlHours === undefined || raw.maxTtlHours === ""
    ? 24
    : Number(raw.maxTtlHours);
  if (
    !Number.isFinite(maxTtlHoursRaw) || maxTtlHoursRaw <= 0 ||
    maxTtlHoursRaw > 168
  ) {
    throw new Error("maxTtlHours must be a positive number up to 168");
  }

  const sshUser = optionalNonEmptyString(raw, "sshUser") ?? "tester";
  if (!SSH_USER_PATTERN.test(sshUser)) {
    throw new Error(`Invalid sshUser "${sshUser}"`);
  }

  const workspaceRaw = optionalNonEmptyString(raw, "workspace");
  if (!workspaceRaw) {
    throw new Error("workspace must be an absolute path inside the guest");
  }
  const workspace = validateWorkspacePath(workspaceRaw);

  const port = validatePort(raw, "port");
  const sshKeyPath = validateOptionalAbsolutePath(raw, "sshKeyPath");
  const hypervisor = validateHypervisorFields(raw);

  return {
    uri,
    baseDomain,
    cloneStrategy,
    storageDir,
    maxInstances: maxInstancesRaw,
    maxTtlHours: maxTtlHoursRaw,
    sshUser,
    workspace,
    ...(port !== undefined ? { port } : {}),
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...hypervisor,
  };
}
