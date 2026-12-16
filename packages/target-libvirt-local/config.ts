// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, normalize } from "@std/path";

export type LibvirtUri = "qemu:///session" | "qemu:///system";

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
  if (!workspaceRaw || !isAbsolute(workspaceRaw)) {
    throw new Error("workspace must be an absolute path inside the guest");
  }
  const workspace = normalize(workspaceRaw).replace(/\/+$/, "") || "/";
  if (workspace === "/tmp" || workspace.startsWith("/tmp/")) {
    throw new Error("workspace must be disk-backed, never under /tmp");
  }

  const host = optionalNonEmptyString(raw, "host");
  if (host && /[\s\0]/.test(host)) {
    throw new Error("host must not contain whitespace");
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
