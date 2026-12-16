// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute } from "@std/path";
import type { TargetProviderDescriptor } from "@otk/target-contract";
import { validateSshHost, validateWorkspacePath } from "@otk/target-ssh-core";

export type LibvirtUri = "qemu:///session" | "qemu:///system";

export const LIBVIRT_PUBLIC_CONFIG_KEYS = [
  "uri",
  "domain",
  "sshUser",
  "workspace",
  "host",
  "port",
  "sshKeyPath",
  "knownHosts",
] as const;

export const LIBVIRT_LOCAL_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "libvirt-local",
  label: "Local libvirt VM",
  description: "Local KVM/QEMU virtual machine managed via virsh and SSH.",
  modes: ["static"],
  fields: [
    {
      key: "uri",
      title: "Libvirt URI",
      description: "Choose user-session or system libvirt connection.",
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

export interface LibvirtTargetConfig extends Record<string, unknown> {
  readonly uri: LibvirtUri;
  readonly domain: string;
  readonly sshUser: string;
  readonly workspace: string;
  readonly host?: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
}

const SSH_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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

/** Validate and normalize a local libvirt VM target configuration. */
export function validateLibvirtTargetConfig(
  raw: Readonly<Record<string, unknown>>,
): LibvirtTargetConfig {
  const uriRaw = optionalNonEmptyString(raw, "uri") ?? "qemu:///session";
  if (uriRaw !== "qemu:///session" && uriRaw !== "qemu:///system") {
    throw new Error(
      `Invalid libvirt URI "${uriRaw}"; expected "qemu:///session" or "qemu:///system"`,
    );
  }

  const domain = optionalNonEmptyString(raw, "domain");
  if (!domain || !DOMAIN_PATTERN.test(domain)) {
    throw new Error("domain must be a valid libvirt domain name");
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

  const host = optionalNonEmptyString(raw, "host");
  if (host) {
    validateSshHost(host);
  }

  let port: number | undefined;
  if (raw.port !== undefined && raw.port !== null && raw.port !== "") {
    const num = Number(raw.port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new Error("port must be an integer between 1 and 65535");
    }
    if (num !== 22) port = num;
  }

  const sshKeyPath = optionalNonEmptyString(raw, "sshKeyPath");
  if (sshKeyPath && !isAbsolute(sshKeyPath)) {
    throw new Error("sshKeyPath must be an absolute path");
  }

  const knownHosts = optionalNonEmptyString(raw, "knownHosts");
  if (knownHosts && !isAbsolute(knownHosts)) {
    throw new Error("knownHosts must be an absolute path");
  }

  return {
    uri: uriRaw,
    domain,
    sshUser,
    workspace,
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
  };
}
