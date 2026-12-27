// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute } from "@std/path";
import {
  TargetError,
  type TargetProviderDescriptor,
  validateTargetForkOverrides,
} from "@otk/target-contract";
import { validateSshUser, validateWorkspacePath } from "@otk/target-ssh-core";
import { parseDocument } from "yaml";
import { parseDigitalOceanSecretRef } from "./secret.ts";

export type DigitalOceanNetworkType = "public" | "private";

export const DEFAULT_DO_POOL_SIZE = "s-4vcpu-8gb";
export const DEFAULT_DO_POOL_MAX_INSTANCES = 4;
export const DEFAULT_DO_POOL_MAX_TTL_HOURS = 4;
export const MAX_CLOUD_INIT_EXTRA_BYTES = 16 * 1024;
export const OTK_DO_TARGET_TAG = "otk-target";

/** Allowlist of fields safe to return in `publicConfig` (NEVER includes `apiTokenRef` or secrets). */
export const DIGITALOCEAN_PUBLIC_CONFIG_KEYS = [
  "dropletId",
  "volumeId",
  "volumeName",
  "volumeSnapshotId",
  "volumeSnapshot",
  "volumeSizeGb",
  "mount",
  "networkType",
  "port",
  "sshUser",
  "workspace",
  "sshKeyPath",
  "knownHosts",
  "image",
  "size",
  "region",
  "sshKeyIds",
  "maxInstances",
  "maxTtlHours",
  "cloudInitExtra",
] as const;

export const DIGITALOCEAN_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "digitalocean",
  label: "DigitalOcean VPS",
  description:
    "Static DigitalOcean droplet or ephemeral droplet pool with pinned SSH, optional block storage, and volume snapshots.",
  modes: ["static", "pool"],
  fields: [
    {
      key: "apiTokenRef",
      title: "DigitalOcean API token secret ref",
      description:
        "Host secret ref only (env:DIGITALOCEAN_ACCESS_TOKEN or file:<name> under ~/.config/otk/secrets/). Never paste raw tokens.",
      type: "string",
      required: true,
      secret: true,
      placeholder: "env:DIGITALOCEAN_ACCESS_TOKEN",
    },
    {
      key: "networkType",
      title: "Network interface",
      description:
        "Select public IPv4 or private VPC IPv4. Pools use this as the default; OTK never falls back across network types.",
      type: "string",
      required: true,
      default: "public",
      options: [
        { value: "public", label: "Public IPv4" },
        { value: "private", label: "Private VPC IPv4" },
      ],
    },
    {
      key: "dropletId",
      title: "Droplet ID",
      description: "Numeric DigitalOcean droplet ID to attach to.",
      type: "integer",
      required: true,
      minimum: 1,
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "image",
      title: "Image slug or snapshot ID",
      description:
        "Default DigitalOcean image slug (e.g. ubuntu-24-04-x64) or numeric snapshot ID; can be overridden per fork.",
      type: "string",
      required: true,
      placeholder: "ubuntu-24-04-x64",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "size",
      title: "Droplet size",
      description:
        "Default droplet size slug (s-4vcpu-8gb); can be overridden per fork.",
      type: "string",
      required: true,
      default: DEFAULT_DO_POOL_SIZE,
      custom: true,
      options: [
        { value: "s-4vcpu-8gb", label: "s-4vcpu-8gb (4 vCPU, 8 GB RAM)" },
        {
          value: "s-8vcpu-16gb-480gb-intel",
          label: "s-8vcpu-16gb-480gb-intel (8 vCPU, 16 GB RAM, 480 GB NVMe)",
        },
        { value: "s-8vcpu-16gb", label: "s-8vcpu-16gb (8 vCPU, 16 GB RAM)" },
        { value: "c-8", label: "c-8 (8 dedicated vCPU, 16 GB RAM)" },
        { value: "c-16", label: "c-16 (16 dedicated vCPU, 32 GB RAM)" },
      ],
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "region",
      title: "Region",
      description:
        "Default DigitalOcean region slug (e.g. sfo3, nyc1); can be overridden per fork.",
      type: "string",
      required: true,
      placeholder: "sfo3",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "volumeSnapshot",
      title: "Volume snapshot (optional)",
      description: "Volume snapshot ID, name prefix, or latest.",
      type: "string",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "volumeSizeGb",
      title: "Volume size in GB (optional)",
      description:
        "Requested volume size. When cloning, the request is at least the snapshot minimum.",
      type: "integer",
      minimum: 1,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "mount",
      title: "Volume mount path (optional)",
      description: "Absolute guest mount path. Defaults to the workspace.",
      type: "string",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "sshKeyIds",
      title: "DO SSH key IDs / fingerprints",
      description:
        "Comma-separated DigitalOcean SSH key numeric IDs or MD5 fingerprints authorized on created droplets.",
      type: "string",
      required: true,
      placeholder: "12345678, aa:bb:cc:...",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "sshUser",
      title: "SSH user",
      description: "SSH login account. Pools use this as the default.",
      type: "string",
      required: true,
      default: "tester",
      placeholder: "tester",
    },
    {
      key: "workspace",
      title: "Guest workspace",
      description:
        "Disk-backed absolute path inside the droplet (never /tmp). Pools use this as the default.",
      type: "string",
      required: true,
      placeholder: "/home/tester/work",
    },
    {
      key: "port",
      title: "SSH port (optional)",
      description:
        "Port the image's SSH server listens on. Pools use this as the default.",
      type: "integer",
      minimum: 1,
      maximum: 65535,
    },
    {
      key: "sshKeyPath",
      title: "Host SSH private key path",
      description:
        "Absolute path to the host SSH private key (required for pool mode, optional for static mode).",
      type: "string",
      placeholder: "/home/user/.ssh/do_ed25519",
    },
    {
      key: "knownHosts",
      title: "Known hosts path (optional)",
      type: "string",
      placeholder: "/home/user/.ssh/do_known_hosts",
      when: [{ key: "mode", op: "eq", value: "static" }],
    },
    {
      key: "maxInstances",
      title: "Max concurrent droplets",
      type: "integer",
      minimum: 1,
      maximum: 32,
      default: DEFAULT_DO_POOL_MAX_INSTANCES,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "maxTtlHours",
      title: "Max droplet TTL (hours)",
      type: "number",
      minimum: 0.25,
      maximum: 168,
      default: DEFAULT_DO_POOL_MAX_TTL_HOURS,
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
    {
      key: "cloudInitExtra",
      title: "Extra cloud-init YAML (optional)",
      description:
        "Optional additional cloud-config YAML appended to OTK host-key and workspace setup (cannot override ssh_keys).",
      type: "string",
      when: [{ key: "mode", op: "eq", value: "pool" }],
    },
  ],
  supportedCapabilities: {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: false, delete: true },
  },
};

export interface DigitalOceanStaticConfig extends Record<string, unknown> {
  readonly dropletId: number;
  readonly apiTokenRef: string;
  readonly networkType: DigitalOceanNetworkType;
  readonly sshUser: string;
  readonly workspace: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
}

export interface DigitalOceanPoolConfig extends Record<string, unknown> {
  readonly apiTokenRef: string;
  readonly image: string;
  readonly size: string;
  readonly region: string;
  readonly networkType: DigitalOceanNetworkType;
  readonly sshKeyIds: string;
  readonly sshUser: string;
  readonly workspace: string;
  readonly sshKeyPath: string;
  readonly port?: number;
  readonly maxInstances: number;
  readonly maxTtlHours: number;
  readonly cloudInitExtra?: string;
  readonly volumeSnapshot?: string;
  readonly volumeSizeGb?: number;
  readonly mount?: string;
}

const IMAGE_ID_PATTERN = /^[1-9][0-9]{0,15}$/;
const IMAGE_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{1,127}$/i;
const SIZE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const REGION_SLUG_PATTERN = /^[a-z]{2,6}[0-9]{1,2}$/;
const SSH_KEY_ID_PATTERN = /^[1-9][0-9]{0,15}$/;
const SSH_MD5_FINGERPRINT_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){15}$/i;
const TAG_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const textEncoder = new TextEncoder();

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

function resolveApiTokenRef(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): string {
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
      "apiTokenRef is required ('env:<VAR>' or 'file:<name>')",
      { status: 400 },
    );
  }
  parseDigitalOceanSecretRef(apiTokenRef);
  return apiTokenRef;
}

/** Validate a numeric DigitalOcean droplet ID (strict positive safe integer). */
export function validateDropletId(
  value: unknown,
  field = "dropletId",
): number {
  if (value === undefined || value === null || value === "") {
    throw new TargetError("invalid_config", `${field} is required`, {
      status: 400,
    });
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9][0-9]{0,15}$/.test(trimmed)) {
      throw new TargetError(
        "invalid_config",
        `${field} must be a positive numeric DigitalOcean droplet ID`,
        { status: 400 },
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new TargetError(
        "invalid_config",
        `${field} must be a positive numeric DigitalOcean droplet ID`,
        { status: 400 },
      );
    }
    return parsed;
  }
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < 1
  ) {
    throw new TargetError(
      "invalid_config",
      `${field} must be a positive numeric DigitalOcean droplet ID`,
      { status: 400 },
    );
  }
  return value;
}

/** Validate a DigitalOcean network interface selector (`"public"` or `"private"`). */
export function validateNetworkType(value: unknown): DigitalOceanNetworkType {
  if (value === undefined || value === null || value === "") {
    return "public";
  }
  if (value !== "public" && value !== "private") {
    throw new TargetError(
      "invalid_config",
      'networkType must be "public" or "private"',
      { status: 400 },
    );
  }
  return value;
}

/** Validate a DigitalOcean image slug or numeric snapshot ID and return normalized string form. */
export function validateDoImage(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TargetError(
        "invalid_config",
        "image must be a valid DigitalOcean image slug or positive numeric snapshot ID",
        { status: 400 },
      );
    }
    return String(value);
  }
  if (typeof value !== "string") {
    throw new TargetError(
      "invalid_config",
      "image must be a valid DigitalOcean image slug or positive numeric snapshot ID",
      { status: 400 },
    );
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    (!IMAGE_ID_PATTERN.test(trimmed) && !IMAGE_SLUG_PATTERN.test(trimmed))
  ) {
    throw new TargetError(
      "invalid_config",
      "image must be a valid DigitalOcean image slug or positive numeric snapshot ID",
      { status: 400 },
    );
  }
  return trimmed;
}

/** Convert a validated image config string into the DO API `image` field (integer ID or slug). */
export function parseDoImagePayload(image: string): number | string {
  const normalized = validateDoImage(image);
  if (IMAGE_ID_PATTERN.test(normalized)) {
    return Number(normalized);
  }
  return normalized;
}

/** Validate a DigitalOcean droplet size slug (e.g. `s-4vcpu-8gb`). */
export function validateDoSize(value: unknown): string {
  const raw = value === undefined || value === null || value === ""
    ? DEFAULT_DO_POOL_SIZE
    : value;
  if (typeof raw !== "string") {
    throw new TargetError("invalid_config", "size must be a string", {
      status: 400,
    });
  }
  const trimmed = raw.trim().toLowerCase();
  if (!SIZE_SLUG_PATTERN.test(trimmed)) {
    throw new TargetError(
      "invalid_config",
      `Invalid DigitalOcean size slug "${raw}"`,
      { status: 400 },
    );
  }
  return trimmed;
}

/** Validate a DigitalOcean region slug (e.g. `sfo3`, `nyc1`). */
export function validateDoRegion(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TargetError("invalid_config", "region is required", {
      status: 400,
    });
  }
  const trimmed = value.trim().toLowerCase();
  if (!REGION_SLUG_PATTERN.test(trimmed)) {
    throw new TargetError(
      "invalid_config",
      `Invalid DigitalOcean region slug "${value}"`,
      { status: 400 },
    );
  }
  return trimmed;
}

export function validateDoVolumeSnapshot(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  const snapshot = optionalNonEmptyString(
    { volumeSnapshot: value },
    "volumeSnapshot",
  );
  if (snapshot && hasControlChars(snapshot)) {
    throw new TargetError("invalid_config", "Invalid volumeSnapshot", {
      status: 400,
    });
  }
  return snapshot;
}

export function validateDoVolumeSizeGb(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const size = typeof value === "string" && /^\d+$/.test(value.trim())
    ? Number(value)
    : value;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
    throw new TargetError(
      "invalid_config",
      "volumeSizeGb must be a positive integer",
      { status: 400 },
    );
  }
  return size;
}

export function validateVolumeMount(value: string): string {
  try {
    const mount = validateWorkspacePath(value);
    if (mount === "/") throw new Error("cannot mount a volume at /");
    return mount;
  } catch (cause) {
    throw new TargetError(
      "invalid_config",
      `Invalid mount: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { status: 400, cause },
    );
  }
}

/** Parse and validate comma-separated DigitalOcean SSH key IDs and/or MD5 fingerprints. */
export function parseDoSshKeyIds(
  value: unknown,
): {
  readonly normalized: string;
  readonly apiValues: readonly (number | string)[];
} {
  let parts: string[];
  if (typeof value === "string") {
    parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  } else if (Array.isArray(value)) {
    parts = value.map((item) => {
      if (typeof item === "number" && Number.isSafeInteger(item)) {
        return String(item);
      }
      if (typeof item === "string") return item.trim();
      throw new TargetError(
        "invalid_config",
        "sshKeyIds entries must be numeric DigitalOcean SSH key IDs or MD5 fingerprints",
        { status: 400 },
      );
    }).filter(Boolean);
  } else {
    throw new TargetError(
      "invalid_config",
      "sshKeyIds must be a comma-separated list of DigitalOcean SSH key IDs or MD5 fingerprints",
      { status: 400 },
    );
  }

  if (parts.length === 0) {
    throw new TargetError(
      "invalid_config",
      "sshKeyIds must contain at least one DigitalOcean SSH key ID or MD5 fingerprint",
      { status: 400 },
    );
  }

  const seen = new Set<string>();
  const normalizedParts: string[] = [];
  const apiValues: (number | string)[] = [];

  for (const item of parts) {
    if (SSH_KEY_ID_PATTERN.test(item)) {
      const id = Number(item);
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new TargetError(
          "invalid_config",
          `Invalid DigitalOcean SSH key ID "${item}"`,
          { status: 400 },
        );
      }
      const key = String(id);
      if (!seen.has(key)) {
        seen.add(key);
        normalizedParts.push(key);
        apiValues.push(id);
      }
      continue;
    }
    if (SSH_MD5_FINGERPRINT_PATTERN.test(item)) {
      const lower = item.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        normalizedParts.push(lower);
        apiValues.push(lower);
      }
      continue;
    }
    throw new TargetError(
      "invalid_config",
      `Invalid DigitalOcean SSH key ID or MD5 fingerprint "${item}"`,
      { status: 400 },
    );
  }

  return {
    normalized: normalizedParts.join(","),
    apiValues,
  };
}

export function validateCloudInitExtra(value: unknown): string | undefined {
  return parseCloudInitExtra(value)?.yaml;
}

/** Parse optional cloud-config before composing it with provider-owned bootstrap commands. */
export function parseCloudInitExtra(value: unknown): {
  readonly yaml: string;
  readonly config: Record<string, unknown> & {
    readonly bootcmd?: readonly unknown[];
    readonly runcmd?: readonly unknown[];
  };
} | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new TargetError("invalid_config", "cloudInitExtra must be a string", {
      status: 400,
    });
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("\0")) {
    throw new TargetError(
      "invalid_config",
      "cloudInitExtra must not contain NUL bytes",
      { status: 400 },
    );
  }
  if (textEncoder.encode(trimmed).byteLength > MAX_CLOUD_INIT_EXTRA_BYTES) {
    throw new TargetError(
      "invalid_config",
      `cloudInitExtra must be at most ${MAX_CLOUD_INIT_EXTRA_BYTES} bytes`,
      { status: 400 },
    );
  }
  let config: unknown;
  try {
    const doc = parseDocument(trimmed, { version: "1.1", stringKeys: true });
    if (doc.errors.length || doc.warnings.length) {
      throw doc.errors[0] ??
        doc.warnings[0];
    }
    config = doc.toJS() ?? {};
  } catch {
    throw new TargetError(
      "invalid_config",
      "cloudInitExtra must be valid cloud-config YAML",
      { status: 400 },
    );
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new TargetError(
      "invalid_config",
      "cloudInitExtra must be a YAML mapping",
      { status: 400 },
    );
  }
  if (Object.hasOwn(config, "ssh_keys")) {
    throw new TargetError(
      "invalid_config",
      "cloudInitExtra must not override ssh_keys (OTK injects ephemeral Ed25519 host keys)",
      { status: 400 },
    );
  }
  const { bootcmd, runcmd, ...extra } = config as Record<string, unknown>;
  if (
    (bootcmd !== undefined && !Array.isArray(bootcmd)) ||
    (runcmd !== undefined && !Array.isArray(runcmd))
  ) {
    throw new TargetError(
      "invalid_config",
      "cloudInitExtra bootcmd and runcmd must be YAML lists",
      { status: 400 },
    );
  }
  return { yaml: trimmed, config: { ...extra, bootcmd, runcmd } };
}

/** Format canonical DigitalOcean instance tag (`otk-inst-<instanceID>`). */
export function formatDoInstanceTag(instanceID: string): string {
  const trimmed = instanceID.trim();
  if (!TAG_SEGMENT_PATTERN.test(trimmed)) {
    throw new TargetError("invalid_instance_id", "Invalid OTK instance ID", {
      status: 400,
    });
  }
  return `otk-inst-${trimmed}`;
}

/** Format canonical DigitalOcean install tag (`otk-install-<installID>`). */
export function formatDoInstallTag(installID: string): string {
  const trimmed = installID.trim();
  if (!TAG_SEGMENT_PATTERN.test(trimmed)) {
    throw new TargetError("invalid_install_id", "Invalid OTK install ID", {
      status: 400,
    });
  }
  return `otk-install-${trimmed}`;
}

/** Format canonical DigitalOcean tag list for a forked droplet. */
export function formatDoForkTags(
  instanceID: string,
  installID: string,
): readonly [string, string, string] {
  return [
    OTK_DO_TARGET_TAG,
    formatDoInstanceTag(instanceID),
    formatDoInstallTag(installID),
  ];
}

/** Extract `instanceID` from a droplet's tags (`otk-inst-<instanceID>`). */
export function parseDoInstanceTag(
  tags: readonly string[] | undefined,
): string | undefined {
  if (!tags || tags.length === 0) return undefined;
  for (const tag of tags) {
    const match = /^otk-inst-([A-Za-z0-9._-]{1,128})$/.exec(tag.trim());
    if (match) return match[1];
  }
  return undefined;
}

/** Return true iff `tags` includes the exact `otk-install-<installID>` ownership tag. */
export function hasDoInstallTag(
  tags: readonly string[] | undefined,
  installID: string,
): boolean {
  if (!tags || tags.length === 0) return false;
  const expected = formatDoInstallTag(installID);
  return tags.some((tag) => tag.trim() === expected);
}

/** Format a valid DigitalOcean droplet hostname (`<= 63` chars, `[a-z0-9-]`). */
export function formatDropletName(
  instanceID: string,
  customName?: string,
): string {
  const base = customName?.trim()
    ? `otk-${customName.trim()}-${instanceID}`
    : `otk-${instanceID}`;
  const sanitized = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return sanitized || "otk-droplet";
}

export function formatVolumeName(instanceID: string): string {
  return `otk-vol-${instanceID.toLowerCase().replaceAll(/[^a-z0-9-]/g, "-")}`
    .slice(0, 64).replace(/-+$/, "");
}

/** Allowlist-driven public projection stripping `apiTokenRef` and any credentials or unknown keys. */
export function publicDigitalOceanConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of DIGITALOCEAN_PUBLIC_CONFIG_KEYS) {
    const value = config[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function validateCommonSshFields(raw: Readonly<Record<string, unknown>>): {
  readonly sshUser: string;
  readonly workspace: string;
  readonly port?: number;
} {
  const sshUserRaw = optionalNonEmptyString(raw, "sshUser") ?? "tester";
  let sshUser: string;
  try {
    sshUser = validateSshUser(sshUserRaw);
  } catch (error) {
    throw new TargetError(
      "invalid_config",
      error instanceof Error ? error.message : "Invalid sshUser",
      { status: 400, cause: error },
    );
  }

  const workspaceRaw = optionalNonEmptyString(raw, "workspace");
  if (!workspaceRaw) {
    throw new TargetError(
      "invalid_config",
      "workspace must be an absolute disk-backed path inside the droplet",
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

  const port = validatePort(raw, "port");
  return {
    sshUser,
    workspace,
    ...(port !== undefined ? { port } : {}),
  };
}

/** Validate and normalize a static DigitalOcean droplet target configuration. */
export function validateDigitalOceanStaticConfig(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): DigitalOceanStaticConfig {
  const apiTokenRef = resolveApiTokenRef(raw, existing);
  const dropletId = validateDropletId(raw.dropletId, "dropletId");
  const networkType = validateNetworkType(raw.networkType);
  const ssh = validateCommonSshFields(raw);
  const sshKeyPath = validateOptionalAbsolutePath(raw, "sshKeyPath");
  const knownHosts = validateOptionalAbsolutePath(raw, "knownHosts");

  return {
    dropletId,
    apiTokenRef,
    networkType,
    ...ssh,
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
  };
}

const FORK_OVERRIDE_KEYS = new Set([
  "image",
  "size",
  "region",
  "sshUser",
  "workspace",
  "networkType",
  "port",
  "volumeSnapshot",
  "volumeSizeGb",
  "mount",
]);

function validateDigitalOceanForkFields(
  raw: Readonly<Record<string, unknown>>,
) {
  const ssh = validateCommonSshFields(raw);
  const volumeSnapshot = validateDoVolumeSnapshot(raw.volumeSnapshot);
  const volumeSizeGb = validateDoVolumeSizeGb(raw.volumeSizeGb);
  const mountPath = optionalNonEmptyString(raw, "mount");
  const mount = mountPath && validateVolumeMount(mountPath);
  if (!mount && (volumeSnapshot || volumeSizeGb)) {
    validateVolumeMount(ssh.workspace);
  }
  return {
    image: validateDoImage(raw.image),
    size: validateDoSize(raw.size),
    region: validateDoRegion(raw.region),
    networkType: validateNetworkType(raw.networkType),
    ...ssh,
    volumeSnapshot,
    volumeSizeGb,
    mount,
  };
}

/** Apply caller-selected provisioning fields without changing host-owned settings. */
export function resolveDigitalOceanForkConfig(
  poolCfg: DigitalOceanPoolConfig,
  overrides: Readonly<Record<string, unknown>> | undefined,
): DigitalOceanPoolConfig {
  const requested = validateTargetForkOverrides(overrides) ?? {};
  const keys = Object.keys(requested);
  if (keys.length === 0) return poolCfg;
  for (const key of keys) {
    if (!FORK_OVERRIDE_KEYS.has(key)) {
      throw new TargetError(
        "invalid_request",
        `Unsupported DigitalOcean fork override: ${key}`,
        { status: 400 },
      );
    }
  }
  if (
    Object.hasOwn(requested, "port") &&
    typeof requested.port !== "number" && typeof requested.port !== "string"
  ) {
    throw new TargetError("invalid_request", "port must be a number", {
      status: 400,
    });
  }
  try {
    const fields = validateDigitalOceanForkFields({ ...poolCfg, ...requested });
    // An explicit port of 22 normalizes to omission, even when the pool has a custom port.
    const { port: _port, ...defaults } = poolCfg;
    return { ...defaults, ...fields };
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    throw new TargetError("invalid_request", error.safeMessage, {
      status: 400,
      cause: error,
    });
  }
}

/** Validate and normalize a DigitalOcean ephemeral droplet pool configuration. */
export function validateDigitalOceanPoolConfig(
  raw: Readonly<Record<string, unknown>>,
  existing?: Readonly<Record<string, unknown>>,
): DigitalOceanPoolConfig {
  const apiTokenRef = resolveApiTokenRef(raw, existing);
  const fork = validateDigitalOceanForkFields(raw);
  const { normalized: sshKeyIds } = parseDoSshKeyIds(raw.sshKeyIds);

  const sshKeyPath = validateOptionalAbsolutePath(raw, "sshKeyPath");
  if (!sshKeyPath) {
    throw new TargetError(
      "invalid_config",
      "sshKeyPath is required for DigitalOcean pool targets",
      { status: 400 },
    );
  }

  let maxInstances = DEFAULT_DO_POOL_MAX_INSTANCES;
  if (
    raw.maxInstances !== undefined &&
    raw.maxInstances !== null &&
    raw.maxInstances !== ""
  ) {
    const num = Number(raw.maxInstances);
    if (!Number.isInteger(num) || num < 1 || num > 32) {
      throw new TargetError(
        "invalid_config",
        "maxInstances must be an integer between 1 and 32",
        { status: 400 },
      );
    }
    maxInstances = num;
  }

  let maxTtlHours = DEFAULT_DO_POOL_MAX_TTL_HOURS;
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

  const cloudInitExtra = validateCloudInitExtra(raw.cloudInitExtra);

  return {
    apiTokenRef,
    ...fork,
    sshKeyIds,
    sshKeyPath,
    maxInstances,
    maxTtlHours,
    ...(cloudInitExtra ? { cloudInitExtra } : {}),
  };
}
