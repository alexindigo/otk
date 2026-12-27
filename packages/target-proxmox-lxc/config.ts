// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute } from "@std/path";
import {
  TargetError,
  type TargetProviderDescriptor,
  validateTargetForkOverrides,
} from "@otk/target-contract";
import {
  validateSshHost,
  validateSshUser,
  validateWorkspacePath,
} from "@otk/target-ssh-core";
import { parseProxmoxSecretRef } from "./secret.ts";

export type ProxmoxManagementTransport = "ssh" | "api";
export type ProxmoxGuestTransport = "pct-exec" | "ssh";
export type ProxmoxCloneMode = "full" | "linked";

export const PROXMOX_MIN_CTID = 100;
export const PROXMOX_MAX_CTID = 999_999_999;
export const DEFAULT_POOL_CTID_MIN = 9000;
export const DEFAULT_POOL_CTID_MAX = 9999;
export const PROXMOX_MIN_CORES = 1;
export const PROXMOX_MAX_CORES = 32;
export const PROXMOX_MIN_MEMORY_MIB = 256;
export const PROXMOX_MAX_MEMORY_MIB = 65_536;

/** Allowlist of fields safe to return in `publicConfig` (NEVER includes `apiTokenRef` or secrets). */
export const PROXMOX_LXC_PUBLIC_CONFIG_KEYS = [
  "node",
  "managementTransport",
  "guestTransport",
  "workspace",
  "ctid",
  "templateCtid",
  "ctidMin",
  "ctidMax",
  "storage",
  "bridge",
  "ipConfig",
  "cloneMode",
  "maxInstances",
  "maxTtlHours",
  "managementHost",
  "managementPort",
  "managementSshUser",
  "managementSshKeyPath",
  "managementKnownHosts",
  "pctUseSudo",
  "apiUrl",
  "tlsFingerprint",
  "guestHost",
  "guestPort",
  "guestSshUser",
  "guestSshKeyPath",
  "guestKnownHosts",
] as const;

export const PROXMOX_LXC_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "proxmox-lxc",
  label: "Proxmox VE LXC",
  description:
    "Static LXC container or ephemeral template-clone pool on a Proxmox VE node with separated management (SSH or HTTPS API) and guest (pct-exec or SSH) transports.",
  modes: ["static", "pool"],
  fields: [
    {
      key: "node",
      title: "Proxmox node",
      type: "string",
      required: true,
      placeholder: "agora",
    },
    {
      key: "managementTransport",
      title: "Management transport",
      description:
        "Channel used for container lifecycle, config, cloning, and snapshots.",
      type: "string",
      required: true,
      default: "ssh",
      options: [
        { value: "ssh", label: "Restricted host SSH (pct)" },
        { value: "api", label: "Proxmox VE HTTPS API (PVEAPIToken)" },
      ],
    },
    {
      key: "guestTransport",
      title: "Guest execution transport",
      description:
        "Channel used for exec, sync, and pull inside the container. pct-exec requires SSH management.",
      type: "string",
      required: true,
      default: "pct-exec",
      options: [
        { value: "pct-exec", label: "pct exec (no guest IP required)" },
        { value: "ssh", label: "Direct guest SSH" },
      ],
    },
    {
      key: "workspace",
      title: "Guest workspace",
      description:
        "Disk-backed absolute path inside the LXC container (never /tmp).",
      type: "string",
      required: true,
      placeholder: "/home/tester/work",
    },
    {
      key: "ctid",
      title: "Container CTID",
      type: "integer",
      required: true,
      minimum: PROXMOX_MIN_CTID,
      maximum: PROXMOX_MAX_CTID,
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "templateCtid",
      title: "Template CTID",
      description:
        "Unprivileged LXC template CTID to clone (privileged templates are rejected).",
      type: "integer",
      required: true,
      minimum: PROXMOX_MIN_CTID,
      maximum: PROXMOX_MAX_CTID,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "ctidMin",
      title: "Pool CTID range start",
      type: "integer",
      required: true,
      minimum: PROXMOX_MIN_CTID,
      maximum: PROXMOX_MAX_CTID,
      default: DEFAULT_POOL_CTID_MIN,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "ctidMax",
      title: "Pool CTID range end",
      type: "integer",
      required: true,
      minimum: PROXMOX_MIN_CTID,
      maximum: PROXMOX_MAX_CTID,
      default: DEFAULT_POOL_CTID_MAX,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "cloneMode",
      title: "Clone mode",
      type: "string",
      required: true,
      default: "full",
      options: [
        { value: "full", label: "Full clone" },
        { value: "linked", label: "Linked clone" },
      ],
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "storage",
      title: "Target storage (optional)",
      type: "string",
      placeholder: "local-lvm",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "bridge",
      title: "Network bridge (optional)",
      type: "string",
      placeholder: "vmbr0",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "ipConfig",
      title: "IP config (optional)",
      type: "string",
      placeholder: "dhcp",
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
      key: "managementHost",
      title: "PVE host (SSH)",
      type: "string",
      required: true,
      placeholder: "agora.home",
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "managementPort",
      title: "PVE SSH port (optional)",
      type: "integer",
      minimum: 1,
      maximum: 65535,
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "managementSshUser",
      title: "PVE SSH user",
      description: "Restricted non-root host SSH account on the Proxmox node.",
      type: "string",
      required: true,
      placeholder: "otk-lxc",
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "managementSshKeyPath",
      title: "PVE SSH key path",
      type: "string",
      required: true,
      placeholder: "/home/user/.ssh/agora_ed25519",
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "managementKnownHosts",
      title: "PVE known hosts path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/pve_known_hosts",
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "pctUseSudo",
      title: "Invoke pct via sudo -n",
      type: "boolean",
      default: false,
      when: [{ key: "managementTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "apiUrl",
      title: "PVE API URL",
      type: "string",
      format: "uri",
      required: true,
      placeholder: "https://agora.home:8006",
      when: [{ key: "managementTransport", op: "eq", value: "api" }],
    },
    {
      key: "apiTokenRef",
      title: "PVE API token secret ref",
      description:
        "Host secret ref only (env:PROXMOX_API_TOKEN or file:<name> under ~/.config/otk/secrets/). Never paste raw tokens.",
      type: "string",
      required: true,
      secret: true,
      placeholder: "env:PROXMOX_API_TOKEN",
      when: [{ key: "managementTransport", op: "eq", value: "api" }],
    },
    {
      key: "tlsFingerprint",
      title: "Pinned TLS SHA-256 fingerprint (optional)",
      description:
        "Leaf certificate SHA-256 fingerprint for self-signed PVE nodes (never disables TLS verification).",
      type: "string",
      placeholder: "sha256:0123...abcd",
      when: [{ key: "managementTransport", op: "eq", value: "api" }],
    },
    {
      key: "guestHost",
      title: "Guest SSH host (optional)",
      type: "string",
      placeholder: "auto-discovered from container",
      when: [
        { key: "mode", op: "eq", value: "static" },
        { key: "guestTransport", op: "eq", value: "ssh" },
      ],
    },
    {
      key: "guestPort",
      title: "Guest SSH port (optional)",
      type: "integer",
      minimum: 1,
      maximum: 65535,
      when: [{ key: "guestTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "guestSshUser",
      title: "Guest SSH user",
      type: "string",
      required: true,
      default: "tester",
      placeholder: "tester",
      when: [{ key: "guestTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "guestSshKeyPath",
      title: "Guest SSH key path",
      type: "string",
      required: true,
      placeholder: "/home/user/.ssh/guest_ed25519",
      when: [{ key: "guestTransport", op: "eq", value: "ssh" }],
    },
    {
      key: "guestKnownHosts",
      title: "Guest known hosts path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/guest_known_hosts",
      when: [
        { key: "mode", op: "eq", value: "static" },
        { key: "guestTransport", op: "eq", value: "ssh" },
      ],
    },
  ],
  supportedCapabilities: {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  },
};

export interface ProxmoxSshManagementConfig {
  readonly managementTransport: "ssh";
  readonly managementHost: string;
  readonly managementPort?: number;
  readonly managementSshUser: string;
  readonly managementSshKeyPath: string;
  readonly managementKnownHosts?: string;
  readonly pctUseSudo?: boolean;
}

export interface ProxmoxApiManagementConfig {
  readonly managementTransport: "api";
  readonly apiUrl: string;
  readonly apiTokenRef: string;
  readonly tlsFingerprint?: string;
}

export type ProxmoxManagementConfig =
  | ProxmoxSshManagementConfig
  | ProxmoxApiManagementConfig;

export interface ProxmoxGuestSshConfig {
  readonly guestHost?: string;
  readonly guestPort?: number;
  readonly guestSshUser: string;
  readonly guestSshKeyPath: string;
  readonly guestKnownHosts?: string;
}

interface ProxmoxBaseConfig extends Record<string, unknown> {
  readonly node: string;
  readonly managementTransport: ProxmoxManagementTransport;
  readonly guestTransport: ProxmoxGuestTransport;
  readonly workspace: string;
  readonly managementHost?: string;
  readonly managementPort?: number;
  readonly managementSshUser?: string;
  readonly managementSshKeyPath?: string;
  readonly managementKnownHosts?: string;
  readonly pctUseSudo?: boolean;
  readonly apiUrl?: string;
  readonly apiTokenRef?: string;
  readonly tlsFingerprint?: string;
  readonly guestHost?: string;
  readonly guestPort?: number;
  readonly guestSshUser?: string;
  readonly guestSshKeyPath?: string;
  readonly guestKnownHosts?: string;
}

export interface ProxmoxLxcStaticConfig extends ProxmoxBaseConfig {
  readonly ctid: number;
}

export interface ProxmoxLxcPoolConfig extends ProxmoxBaseConfig {
  readonly templateCtid: number;
  readonly ctidMin: number;
  readonly ctidMax: number;
  readonly storage?: string;
  readonly bridge?: string;
  readonly ipConfig?: string;
  readonly cloneMode: ProxmoxCloneMode;
  readonly maxInstances: number;
  readonly maxTtlHours: number;
}

export interface ProxmoxLxcForkOverrides {
  readonly cores?: number;
  readonly memory?: number;
}

const PROXMOX_FORK_OVERRIDE_KEYS = new Set(["cores", "memory"]);

function parseForkIntOverride(
  value: unknown,
  field: "cores" | "memory",
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  let num: unknown;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new TargetError(
        "invalid_override",
        `${field} must be an integer between ${min} and ${max}`,
        { status: 400 },
      );
    }
    num = Number(trimmed);
  } else if (typeof value === "number") {
    num = value;
  } else {
    throw new TargetError(
      "invalid_override",
      `${field} must be an integer between ${min} and ${max}`,
      { status: 400 },
    );
  }
  if (
    typeof num !== "number" ||
    !Number.isSafeInteger(num) ||
    num < min ||
    num > max
  ) {
    throw new TargetError(
      "invalid_override",
      `${field} must be an integer between ${min} and ${max}`,
      { status: 400 },
    );
  }
  return num;
}

/** Validate per-fork resource overrides (`cores` 1..32, `memory` 256..65536 MiB) for Proxmox LXC pools. */
export function validateProxmoxLxcForkOverrides(
  raw?: Readonly<Record<string, unknown>>,
): ProxmoxLxcForkOverrides {
  const requested = validateTargetForkOverrides(raw);
  if (!requested) return {};
  const keys = Object.keys(requested);
  if (keys.length === 0) return {};
  const unknown = keys.filter((key) => !PROXMOX_FORK_OVERRIDE_KEYS.has(key));
  if (unknown.length > 0) {
    throw new TargetError(
      "invalid_override",
      `Unsupported Proxmox LXC fork override${
        unknown.length === 1 ? "" : "s"
      }: ${unknown.sort().join(", ")}`,
      { status: 400 },
    );
  }
  const cores = parseForkIntOverride(
    requested.cores,
    "cores",
    PROXMOX_MIN_CORES,
    PROXMOX_MAX_CORES,
  );
  const memory = parseForkIntOverride(
    requested.memory,
    "memory",
    PROXMOX_MIN_MEMORY_MIB,
    PROXMOX_MAX_MEMORY_MIB,
  );
  return {
    ...(cores !== undefined ? { cores } : {}),
    ...(memory !== undefined ? { memory } : {}),
  };
}

const NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const STORAGE_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const BRIDGE_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;
const IP_CONFIG_PATTERN = /^[A-Za-z0-9.:/,=_-]{1,128}$/;
const SNAPSHOT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const INSTALL_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;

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
    throw new TargetError("invalid_config", `${field} must be a string`, {
      status: 400,
    });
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
    throw new TargetError(
      "invalid_config",
      `${field} must be an integer between 1 and 65535`,
      { status: 400 },
    );
  }
  return num !== 22 ? num : undefined;
}

function validateOptionalAbsolutePath(
  raw: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const value = optionalNonEmptyString(raw, field);
  if (value !== undefined && (!isAbsolute(value) || hasControlChars(value))) {
    throw new TargetError(
      "invalid_config",
      `${field} must be a valid absolute path`,
      { status: 400 },
    );
  }
  return value;
}

/** Validate a Proxmox VE node name. */
export function validateNodeName(node: string): string {
  const trimmed = node.trim();
  if (!NODE_PATTERN.test(trimmed)) {
    throw new TargetError(
      "invalid_config",
      `Invalid Proxmox node name "${node}"`,
      { status: 400 },
    );
  }
  return trimmed;
}

/** Validate a Proxmox VE container CTID (`100..999999999`). */
export function validateCtid(value: unknown, field = "ctid"): number {
  if (value === undefined || value === null || value === "") {
    throw new TargetError("invalid_config", `${field} is required`, {
      status: 400,
    });
  }
  const num = Number(value);
  if (
    !Number.isInteger(num) || num < PROXMOX_MIN_CTID || num > PROXMOX_MAX_CTID
  ) {
    throw new TargetError(
      "invalid_config",
      `${field} must be an integer between ${PROXMOX_MIN_CTID} and ${PROXMOX_MAX_CTID}`,
      { status: 400 },
    );
  }
  return num;
}

/** Validate a Proxmox LXC snapshot name. */
export function validateSnapshotName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "current" || !SNAPSHOT_NAME_PATTERN.test(trimmed)) {
    throw new TargetError(
      "invalid_snapshot_name",
      "Snapshot name must start with a letter, contain only [A-Za-z0-9._-], and be at most 40 characters",
      { status: 400 },
    );
  }
  return trimmed;
}

/** Validate and normalize a Proxmox VE HTTPS API base URL. */
export function validateProxmoxApiUrl(raw: string): string {
  if (!raw || hasControlChars(raw)) {
    throw new TargetError(
      "invalid_config",
      "apiUrl must be a valid https:// URL",
      { status: 400 },
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TargetError(
      "invalid_config",
      "apiUrl must be a valid https:// URL",
      { status: 400 },
    );
  }
  if (parsed.protocol !== "https:") {
    throw new TargetError(
      "invalid_config",
      "apiUrl must use https:// (plaintext HTTP is not allowed)",
      { status: 400 },
    );
  }
  if (parsed.username || parsed.password) {
    throw new TargetError(
      "invalid_config",
      "apiUrl must not embed credentials",
      { status: 400 },
    );
  }
  if (parsed.search || parsed.hash) {
    throw new TargetError(
      "invalid_config",
      "apiUrl must not contain query parameters or fragments",
      { status: 400 },
    );
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/** Normalize a SHA-256 TLS certificate fingerprint to lowercase 64-hex characters. */
export function normalizeTlsFingerprint(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^sha256:/i, "")
    .replaceAll(":", "")
    .replaceAll(" ", "");
  if (!HEX_64_PATTERN.test(stripped)) {
    throw new TargetError(
      "invalid_config",
      "tlsFingerprint must be a valid SHA-256 hex fingerprint (64 hex digits, optional sha256: prefix or colon separators)",
      { status: 400 },
    );
  }
  return stripped.toLowerCase();
}

/** Parse a Proxmox comma-separated `features:` string into ordered `[key, value]` entries. */
export function parseFeaturesList(
  features?: string,
): Array<[string, string]> {
  if (!features) return [];
  const entries: Array<[string, string]> = [];
  for (const part of features.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      entries.push([trimmed, "1"]);
    } else {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k) entries.push([k, v]);
    }
  }
  return entries;
}

/**
 * Merge `nesting=1` into an existing Proxmox LXC `features:` value without
 * clobbering any other feature flags (e.g. `keyctl=1,fuse=1` -> `keyctl=1,fuse=1,nesting=1`).
 */
export function mergeNestingFeature(existingFeatures?: string): string {
  const entries = parseFeaturesList(existingFeatures);
  const out: Array<[string, string]> = [];
  let sawNesting = false;
  for (const [k, v] of entries) {
    if (k === "nesting") {
      if (!sawNesting) {
        out.push(["nesting", "1"]);
        sawNesting = true;
      }
    } else {
      out.push([k, v]);
    }
  }
  if (!sawNesting) {
    out.push(["nesting", "1"]);
  }
  return out.map(([k, v]) => `${k}=${v}`).join(",");
}

/** Return true iff `features` explicitly enables `nesting=1`. */
export function hasNestingEnabled(features?: string): boolean {
  return parseFeaturesList(features).some(([k, v]) =>
    k === "nesting" && v === "1"
  );
}

/** Verify read-back `after` enables `nesting=1` AND retains all pre-existing non-nesting flags from `before`. */
export function verifyMergedFeatures(
  before?: string,
  after?: string,
): boolean {
  if (!hasNestingEnabled(after)) return false;
  const afterMap = new Map(parseFeaturesList(after));
  for (const [k, v] of parseFeaturesList(before)) {
    if (k === "nesting") continue;
    if (afterMap.get(k) !== v) return false;
  }
  return true;
}

/** Merge `bridge` and/or `ipConfig` overrides into an existing Proxmox `net0` string. */
export function mergeNet0Config(
  existingNet0: string | undefined,
  bridge: string | undefined,
  ipConfig: string | undefined,
): string | undefined {
  if (!bridge && !ipConfig) return undefined;
  const entries: Array<[string, string]> = [];
  if (existingNet0) {
    for (const part of existingNet0.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        entries.push([
          trimmed.slice(0, eq).trim(),
          trimmed.slice(eq + 1).trim(),
        ]);
      }
    }
  }

  const upsert = (key: string, value: string) => {
    const idx = entries.findIndex(([k]) => k === key);
    if (idx >= 0) entries[idx] = [key, value];
    else entries.push([key, value]);
  };

  if (!entries.some(([k]) => k === "name")) {
    entries.unshift(["name", "eth0"]);
  }
  if (bridge) {
    upsert("bridge", bridge);
  } else if (!entries.some(([k]) => k === "bridge")) {
    upsert("bridge", "vmbr0");
  }
  if (ipConfig) {
    const parts = ipConfig.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      const first = parts[0];
      if (first.includes("=")) {
        for (const p of parts) {
          const eq = p.indexOf("=");
          if (eq > 0) upsert(p.slice(0, eq), p.slice(eq + 1));
        }
      } else {
        upsert("ip", first);
        for (let i = 1; i < parts.length; i++) {
          const eq = parts[i].indexOf("=");
          if (eq > 0) upsert(parts[i].slice(0, eq), parts[i].slice(eq + 1));
        }
      }
    }
  }
  return entries.map(([k, v]) => `${k}=${v}`).join(",");
}

/** Format canonical OTK ownership description marker for an ephemeral clone. */
export function formatOtkDescription(instanceID: string): string {
  const trimmed = instanceID.trim();
  if (!INSTANCE_ID_PATTERN.test(trimmed)) {
    throw new TargetError("invalid_instance_id", "Invalid OTK instance ID", {
      status: 400,
    });
  }
  return `otk-managed=${trimmed}`;
}

/** Parse canonical `otk-managed=<instanceID>` marker from a container description. */
export function parseOtkDescription(description?: string): string | undefined {
  if (!description) return undefined;
  const lines = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  for (const line of lines) {
    const match = /^otk-managed=([A-Za-z0-9._-]{1,128})$/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

/** Format canonical Proxmox semicolon-delimited OTK ownership tags. */
export function formatOtkTags(installID: string): string {
  const trimmed = installID.trim();
  if (!INSTALL_ID_PATTERN.test(trimmed)) {
    throw new TargetError("invalid_install_id", "Invalid OTK install ID", {
      status: 400,
    });
  }
  return `otk;otk-install-${trimmed}`;
}

/** Parse Proxmox container tags string (`;` or `,` or space delimited). */
export function parseOtkTags(tags?: string): string[] {
  if (!tags) return [];
  return tags
    .split(/[;,\s]+/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/** Return true iff `tags` includes the exact `otk-install-<installID>` ownership tag. */
export function hasOtkInstallTag(
  tags: string | undefined,
  installID: string,
): boolean {
  const expected = `otk-install-${installID.trim()}`;
  return parseOtkTags(tags).includes(expected);
}

/** Allowlist-driven public projection stripping `apiTokenRef` and any credentials or unknown keys. */
export function publicProxmoxLxcConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PROXMOX_LXC_PUBLIC_CONFIG_KEYS) {
    const value = config[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Extract validated management transport config from a validated Proxmox config or destroyMeta. */
export function extractManagementConfig(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): ProxmoxManagementConfig {
  const transportRaw = optionalNonEmptyString(raw, "managementTransport") ??
    "ssh";
  if (transportRaw !== "ssh" && transportRaw !== "api") {
    throw new TargetError(
      "invalid_config",
      `Invalid managementTransport "${transportRaw}"; expected "ssh" or "api"`,
      { status: 400 },
    );
  }

  if (transportRaw === "ssh") {
    const managementHost = optionalNonEmptyString(raw, "managementHost");
    if (!managementHost) {
      throw new TargetError(
        "invalid_config",
        "managementHost is required when managementTransport is 'ssh'",
        { status: 400 },
      );
    }
    validateSshHost(managementHost);
    const managementPort = validatePort(raw, "managementPort");
    const managementSshUser = optionalNonEmptyString(raw, "managementSshUser");
    if (!managementSshUser) {
      throw new TargetError(
        "invalid_config",
        "managementSshUser is required when managementTransport is 'ssh'",
        { status: 400 },
      );
    }
    validateSshUser(managementSshUser);
    const managementSshKeyPath = validateOptionalAbsolutePath(
      raw,
      "managementSshKeyPath",
    );
    if (!managementSshKeyPath) {
      throw new TargetError(
        "invalid_config",
        "managementSshKeyPath is required when managementTransport is 'ssh'",
        { status: 400 },
      );
    }
    const managementKnownHosts = validateOptionalAbsolutePath(
      raw,
      "managementKnownHosts",
    );
    let pctUseSudo: boolean | undefined;
    if (raw.pctUseSudo !== undefined && raw.pctUseSudo !== null) {
      if (typeof raw.pctUseSudo !== "boolean") {
        throw new TargetError(
          "invalid_config",
          "pctUseSudo must be a boolean",
          { status: 400 },
        );
      }
      if (raw.pctUseSudo) pctUseSudo = true;
    }
    return {
      managementTransport: "ssh",
      managementHost,
      ...(managementPort !== undefined ? { managementPort } : {}),
      managementSshUser,
      managementSshKeyPath,
      ...(managementKnownHosts ? { managementKnownHosts } : {}),
      ...(pctUseSudo ? { pctUseSudo } : {}),
    };
  }

  const apiUrlRaw = optionalNonEmptyString(raw, "apiUrl");
  if (!apiUrlRaw) {
    throw new TargetError(
      "invalid_config",
      "apiUrl is required when managementTransport is 'api'",
      { status: 400 },
    );
  }
  const apiUrl = validateProxmoxApiUrl(apiUrlRaw);

  let apiTokenRef = optionalNonEmptyString(raw, "apiTokenRef");
  if (
    !apiTokenRef &&
    existing &&
    typeof existing.apiTokenRef === "string" &&
    existing.apiTokenRef.trim()
  ) {
    apiTokenRef = existing.apiTokenRef.trim();
  }
  if (!apiTokenRef) {
    throw new TargetError(
      "invalid_secret_ref",
      "apiTokenRef is required when managementTransport is 'api' ('env:<VAR>' or 'file:<name>')",
      { status: 400 },
    );
  }
  parseProxmoxSecretRef(apiTokenRef);

  const tlsFingerprintRaw = optionalNonEmptyString(raw, "tlsFingerprint");
  const tlsFingerprint = tlsFingerprintRaw
    ? normalizeTlsFingerprint(tlsFingerprintRaw)
    : undefined;

  return {
    managementTransport: "api",
    apiUrl,
    apiTokenRef,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
  };
}

function validateCommonConfig(
  raw: Readonly<Record<string, unknown>>,
  mode: "static" | "pool",
  existing?: Readonly<Record<string, unknown>>,
): ProxmoxBaseConfig {
  const nodeRaw = optionalNonEmptyString(raw, "node");
  if (!nodeRaw) {
    throw new TargetError("invalid_config", "node is required", {
      status: 400,
    });
  }
  const node = validateNodeName(nodeRaw);

  const management = extractManagementConfig(raw, existing);

  const guestTransportRaw = optionalNonEmptyString(raw, "guestTransport") ??
    (management.managementTransport === "api" ? "ssh" : "pct-exec");
  if (guestTransportRaw !== "pct-exec" && guestTransportRaw !== "ssh") {
    throw new TargetError(
      "invalid_config",
      `Invalid guestTransport "${guestTransportRaw}"; expected "pct-exec" or "ssh"`,
      { status: 400 },
    );
  }
  if (
    management.managementTransport === "api" &&
    guestTransportRaw === "pct-exec"
  ) {
    throw new TargetError(
      "invalid_transport_combination",
      "guestTransport 'pct-exec' is only valid when managementTransport is 'ssh'; use guestTransport 'ssh' with Proxmox API management",
      { status: 400 },
    );
  }

  const workspaceRaw = optionalNonEmptyString(raw, "workspace");
  if (!workspaceRaw) {
    throw new TargetError(
      "invalid_config",
      "workspace must be an absolute disk-backed path inside the container",
      { status: 400 },
    );
  }
  let workspace: string;
  try {
    workspace = validateWorkspacePath(workspaceRaw);
  } catch (error) {
    throw new TargetError(
      "invalid_config",
      error instanceof Error ? error.message : "Invalid workspace path",
      { status: 400, cause: error },
    );
  }

  let guestFields: Partial<ProxmoxGuestSshConfig> = {};
  if (guestTransportRaw === "ssh") {
    const guestHost = mode === "static"
      ? optionalNonEmptyString(raw, "guestHost")
      : undefined;
    if (guestHost) {
      validateSshHost(guestHost);
    }
    const guestPort = validatePort(raw, "guestPort");
    const guestSshUser = optionalNonEmptyString(raw, "guestSshUser") ??
      "tester";
    validateSshUser(guestSshUser);
    const guestSshKeyPath = validateOptionalAbsolutePath(
      raw,
      "guestSshKeyPath",
    );
    if (!guestSshKeyPath) {
      throw new TargetError(
        "invalid_config",
        "guestSshKeyPath is required when guestTransport is 'ssh'",
        { status: 400 },
      );
    }
    const guestKnownHosts = mode === "static"
      ? validateOptionalAbsolutePath(raw, "guestKnownHosts")
      : undefined;
    guestFields = {
      ...(guestHost ? { guestHost } : {}),
      ...(guestPort !== undefined ? { guestPort } : {}),
      guestSshUser,
      guestSshKeyPath,
      ...(guestKnownHosts ? { guestKnownHosts } : {}),
    };
  }

  return {
    node,
    ...management,
    guestTransport: guestTransportRaw,
    workspace,
    ...guestFields,
  };
}

/** Validate and normalize a static Proxmox VE LXC container target configuration. */
export function validateProxmoxLxcStaticConfig(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): ProxmoxLxcStaticConfig {
  const base = validateCommonConfig(raw, "static", existing);
  const ctid = validateCtid(raw.ctid, "ctid");
  return {
    ...base,
    ctid,
  };
}

/** Validate and normalize a Proxmox VE LXC template-clone pool configuration. */
export function validateProxmoxLxcPoolConfig(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): ProxmoxLxcPoolConfig {
  const base = validateCommonConfig(raw, "pool", existing);
  const templateCtid = validateCtid(raw.templateCtid, "templateCtid");
  const ctidMin = validateCtid(
    raw.ctidMin !== undefined && raw.ctidMin !== null && raw.ctidMin !== ""
      ? raw.ctidMin
      : DEFAULT_POOL_CTID_MIN,
    "ctidMin",
  );
  const ctidMax = validateCtid(
    raw.ctidMax !== undefined && raw.ctidMax !== null && raw.ctidMax !== ""
      ? raw.ctidMax
      : DEFAULT_POOL_CTID_MAX,
    "ctidMax",
  );
  if (ctidMin > ctidMax) {
    throw new TargetError(
      "invalid_config",
      "ctidMin must be less than or equal to ctidMax",
      { status: 400 },
    );
  }

  const cloneModeRaw = optionalNonEmptyString(raw, "cloneMode") ?? "full";
  if (cloneModeRaw !== "full" && cloneModeRaw !== "linked") {
    throw new TargetError(
      "invalid_config",
      `Invalid cloneMode "${cloneModeRaw}"; expected "full" or "linked"`,
      { status: 400 },
    );
  }

  const storage = optionalNonEmptyString(raw, "storage");
  if (storage !== undefined && !STORAGE_PATTERN.test(storage)) {
    throw new TargetError(
      "invalid_config",
      `Invalid Proxmox storage name "${storage}"`,
      { status: 400 },
    );
  }

  const bridge = optionalNonEmptyString(raw, "bridge");
  if (bridge !== undefined && !BRIDGE_PATTERN.test(bridge)) {
    throw new TargetError(
      "invalid_config",
      `Invalid network bridge name "${bridge}"`,
      { status: 400 },
    );
  }

  const ipConfig = optionalNonEmptyString(raw, "ipConfig");
  if (ipConfig !== undefined && !IP_CONFIG_PATTERN.test(ipConfig)) {
    throw new TargetError(
      "invalid_config",
      `Invalid ipConfig "${ipConfig}"`,
      { status: 400 },
    );
  }

  let maxInstances = 4;
  if (
    raw.maxInstances !== undefined &&
    raw.maxInstances !== null &&
    raw.maxInstances !== ""
  ) {
    const num = Number(raw.maxInstances);
    if (!Number.isInteger(num) || num < 1 || num > 64) {
      throw new TargetError(
        "invalid_config",
        "maxInstances must be an integer between 1 and 64",
        { status: 400 },
      );
    }
    maxInstances = num;
  }

  let maxTtlHours = 24;
  if (
    raw.maxTtlHours !== undefined &&
    raw.maxTtlHours !== null &&
    raw.maxTtlHours !== ""
  ) {
    const num = Number(raw.maxTtlHours);
    if (!Number.isFinite(num) || num < 0.25 || num > 168) {
      throw new TargetError(
        "invalid_config",
        "maxTtlHours must be a number between 0.25 and 168",
        { status: 400 },
      );
    }
    maxTtlHours = num;
  }

  return {
    ...base,
    templateCtid,
    ctidMin,
    ctidMax,
    ...(storage ? { storage } : {}),
    ...(bridge ? { bridge } : {}),
    ...(ipConfig ? { ipConfig } : {}),
    cloneMode: cloneModeRaw,
    maxInstances,
    maxTtlHours,
  };
}
