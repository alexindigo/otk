// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetSnapshot, TargetState } from "@otk/target-contract";
import type { ProxmoxCloneMode } from "./config.ts";

export interface ProxmoxContainerSummary {
  readonly ctid: number;
  readonly status: TargetState;
  readonly name?: string;
  readonly tags?: string;
}

export interface ProxmoxContainerConfig {
  readonly ctid: number;
  readonly unprivileged: boolean;
  readonly features?: string;
  readonly description?: string;
  readonly tags?: string;
  readonly net0?: string;
  readonly raw?: Readonly<Record<string, string>>;
}

export interface ProxmoxCloneRequest {
  readonly templateCtid: number;
  readonly newCtid: number;
  readonly hostname: string;
  readonly description?: string;
  readonly cloneMode: ProxmoxCloneMode;
  readonly storage?: string;
}

export interface ProxmoxConfigUpdate {
  readonly features?: string;
  readonly description?: string;
  readonly tags?: string;
  readonly net0?: string;
}

export type ProxmoxCloneOutcome =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly collision: boolean;
    readonly message: string;
  };

export interface ProxmoxStatusResult {
  readonly state: TargetState;
  readonly notFound?: boolean;
  readonly detail?: string;
}

export interface ProxmoxConfigResult {
  readonly config?: ProxmoxContainerConfig;
  readonly notFound?: boolean;
}

/** Shared Proxmox VE container management interface implemented by SSH (`pct`) and HTTPS API transports. */
export interface ProxmoxManager {
  listContainers(
    signal?: AbortSignal,
  ): Promise<readonly ProxmoxContainerSummary[]>;
  getStatus(ctid: number, signal?: AbortSignal): Promise<ProxmoxStatusResult>;
  getConfig(ctid: number, signal?: AbortSignal): Promise<ProxmoxConfigResult>;
  updateConfig(
    ctid: number,
    update: ProxmoxConfigUpdate,
    signal?: AbortSignal,
  ): Promise<void>;
  cloneContainer(
    req: ProxmoxCloneRequest,
    signal?: AbortSignal,
  ): Promise<ProxmoxCloneOutcome>;
  startContainer(ctid: number, signal?: AbortSignal): Promise<void>;
  shutdownContainer(ctid: number, signal?: AbortSignal): Promise<void>;
  stopContainer(ctid: number, signal?: AbortSignal): Promise<void>;
  destroyContainer(ctid: number, signal?: AbortSignal): Promise<void>;
  discoverGuestIp(
    ctid: number,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  listSnapshots(
    ctid: number,
    signal?: AbortSignal,
  ): Promise<readonly TargetSnapshot[]>;
  createSnapshot(
    ctid: number,
    name: string,
    signal?: AbortSignal,
  ): Promise<TargetSnapshot>;
  revertSnapshot(
    ctid: number,
    name: string,
    signal?: AbortSignal,
  ): Promise<void>;
  deleteSnapshot(
    ctid: number,
    name: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

/** Map Proxmox container state strings to canonical OTK `TargetState`. */
export function mapProxmoxState(raw: string): TargetState {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "running") return "running";
  if (normalized === "stopped") return "stopped";
  if (normalized === "starting" || normalized === "mounted") return "starting";
  if (normalized === "stopping" || normalized === "shutdown") return "stopping";
  if (normalized === "error" || normalized === "failed") return "error";
  return "unknown";
}

/** Return true iff an error message indicates the target CTID does not exist. */
export function isProxmoxNotFoundError(message: string, ctid: number): boolean {
  const detail = message.trim();
  const config =
    /^configuration file '(?:\/etc\/pve\/)?nodes\/[^/]+\/lxc\/(\d+)\.conf' does not exist$/i
      .exec(detail);
  const guest = /^(?:ct|container|vm) '?(\d+)'? (?:does not exist|not found)$/i
    .exec(detail);
  return (config ?? guest)?.[1] === String(ctid);
}

/** Ignore a redundant stop only if Proxmox reports this CT is already stopped. */
export function isProxmoxNotRunningError(
  message: string,
  ctid: number,
): boolean {
  const guest = /^ct (\d+) (?:not running|already stopped)$/i.exec(
    message.trim(),
  );
  return guest?.[1] === String(ctid);
}

/** Return true iff a clone failure indicates the candidate CTID is already taken. */
export function isProxmoxCtidCollisionError(message: string): boolean {
  return /already exists|ct\s+\d+\s+already|vm\s+\d+\s+already|unable to create.*exists/i
    .test(message);
}

/** Return true iff an IPv4 address is a usable non-loopback, non-link-local guest address. */
export function isUsableGuestIpv4(ip: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return false;
  if (ip.startsWith("127.") || ip.startsWith("169.254.") || ip === "0.0.0.0") {
    return false;
  }
  return ip.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}
