// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute } from "@std/path";
import type { TargetProviderDescriptor } from "@otk/target-contract";
import {
  type SshPlatform,
  validateSshHost,
  validateSshUser,
  validateWorkspacePath,
} from "@otk/target-ssh-core";

export const SSH_TARGET_PUBLIC_CONFIG_KEYS = [
  "host",
  "port",
  "sshUser",
  "workspace",
  "sshKeyPath",
  "knownHosts",
  "hostKeyAlias",
  "platform",
] as const;

export const SSH_TARGET_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "ssh-target",
  label: "SSH Host / LAN VM",
  description:
    "Static LAN VM, physical Linux host, macOS build machine, or Windows host accessed over hardened SSH.",
  modes: ["static"],
  fields: [
    {
      key: "host",
      title: "Host",
      type: "string",
      required: true,
      placeholder: "192.168.1.50 or build.home",
    },
    {
      key: "port",
      title: "SSH port (optional)",
      type: "integer",
      minimum: 1,
      maximum: 65535,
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
      title: "Workspace",
      type: "string",
      required: true,
      placeholder: "/home/tester/work or C:/Users/tester/work",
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
    },
    {
      key: "hostKeyAlias",
      title: "Host key alias (optional)",
      description:
        "Pin SSH host-key verification under a logical alias instead of the raw IP or hostname.",
      type: "string",
      placeholder: "windows-test-815",
    },
    {
      key: "platform",
      title: "Platform",
      description:
        "Select Linux (GNU base64 -d), macOS (BSD base64 -D), or Windows (PowerShell UTF-16LE -EncodedCommand) remote command encoding.",
      type: "string",
      required: true,
      default: "linux",
      options: [
        { value: "linux", label: "Linux" },
        { value: "macos", label: "macOS" },
        { value: "windows", label: "Windows" },
      ],
    },
  ],
  supportedCapabilities: {},
};

export interface SshTargetConfig extends Record<string, unknown> {
  readonly host: string;
  readonly port?: number;
  readonly sshUser: string;
  readonly workspace: string;
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
  readonly hostKeyAlias?: string;
  readonly platform: SshPlatform;
}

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

/** Allowlist-driven public projection stripping any internal or unknown keys. */
export function publicSshTargetConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SSH_TARGET_PUBLIC_CONFIG_KEYS) {
    const value = config[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Validate and normalize a static SSH host / LAN VM target configuration. */
export function validateSshTargetConfig(
  raw: Readonly<Record<string, unknown>>,
): SshTargetConfig {
  const hostRaw = optionalNonEmptyString(raw, "host");
  if (!hostRaw) {
    throw new Error("host must be a non-empty hostname or IP address");
  }
  const host = validateSshHost(hostRaw);

  let port: number | undefined;
  if (raw.port !== undefined && raw.port !== null && raw.port !== "") {
    const num = Number(raw.port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new Error("port must be an integer between 1 and 65535");
    }
    if (num !== 22) port = num;
  }

  const sshUserRaw = optionalNonEmptyString(raw, "sshUser") ?? "tester";
  const sshUser = validateSshUser(sshUserRaw);

  const platformRaw = optionalNonEmptyString(raw, "platform") ?? "linux";
  if (
    platformRaw !== "linux" &&
    platformRaw !== "macos" &&
    platformRaw !== "windows"
  ) {
    throw new Error(
      `Invalid platform "${platformRaw}"; expected "linux", "macos", or "windows"`,
    );
  }
  const platform: SshPlatform = platformRaw;

  const workspaceRaw = optionalNonEmptyString(raw, "workspace");
  if (!workspaceRaw) {
    throw new Error("workspace must be an absolute path inside the target");
  }
  const workspace = validateWorkspacePath(workspaceRaw, platform);

  const sshKeyPath = optionalNonEmptyString(raw, "sshKeyPath");
  if (
    sshKeyPath !== undefined &&
    (!isAbsolute(sshKeyPath) || hasControlChars(sshKeyPath))
  ) {
    throw new Error("sshKeyPath must be a valid absolute path");
  }

  const knownHosts = optionalNonEmptyString(raw, "knownHosts");
  if (
    knownHosts !== undefined &&
    (!isAbsolute(knownHosts) || hasControlChars(knownHosts))
  ) {
    throw new Error("knownHosts must be a valid absolute path");
  }

  const hostKeyAliasRaw = optionalNonEmptyString(raw, "hostKeyAlias");
  const hostKeyAlias = hostKeyAliasRaw
    ? validateSshHost(hostKeyAliasRaw)
    : undefined;

  return {
    host,
    ...(port !== undefined ? { port } : {}),
    sshUser,
    workspace,
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
    ...(hostKeyAlias ? { hostKeyAlias } : {}),
    platform,
  };
}
