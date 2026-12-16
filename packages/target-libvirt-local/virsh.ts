// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetSnapshot, TargetState } from "@otk/target-contract";
import type { LibvirtUri } from "./config.ts";

export interface VirshOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type VirshRunner = (
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<VirshOutput>;

export function virshEnv(uri: LibvirtUri): Record<string, string> {
  const env: Record<string, string> = {
    PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
    LC_ALL: "C",
  };
  if (uri === "qemu:///session") {
    const runtime = Deno.env.get("XDG_RUNTIME_DIR");
    if (runtime) env.XDG_RUNTIME_DIR = runtime;
    const home = Deno.env.get("HOME");
    if (home) env.HOME = home;
  }
  return env;
}

export async function defaultVirshRunner(
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
): Promise<VirshOutput> {
  const output = await new Deno.Command("virsh", {
    args: [...args],
    clearEnv: true,
    env: options?.env ? { ...options.env } : {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      LC_ALL: "C",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: options?.signal,
  }).output();
  const dec = new TextDecoder();
  return {
    code: output.code,
    stdout: dec.decode(output.stdout),
    stderr: dec.decode(output.stderr),
  };
}

export function parseDomainState(output: string): TargetState {
  const value = output.trim().toLowerCase();
  if (value === "running" || value === "idle") return "running";
  if (value === "shut off" || value === "paused" || value === "pmsuspended") {
    return "stopped";
  }
  if (value === "in shutdown") return "stopping";
  if (value === "crashed" || value === "dying") return "error";
  return "unknown";
}

export function parseDomifaddrOutput(output: string): string | undefined {
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Name") || line.startsWith("---")) continue;
    const match = /\b(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?\b/.exec(line);
    if (!match) continue;
    const ip = match[1];
    if (ip.startsWith("127.")) continue;
    return ip;
  }
  return undefined;
}

export function parseSnapshotListOutput(output: string): TargetSnapshot[] {
  return output.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((name) => ({ name }));
}

async function runVirsh(
  runner: VirshRunner,
  uri: LibvirtUri,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<VirshOutput> {
  return await runner(["-c", uri, ...args], { env: virshEnv(uri), signal });
}

export async function virshDomainState(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<{ readonly state: TargetState; readonly detail?: string }> {
  const res = await runVirsh(runner, uri, ["domstate", "--", domain], signal);
  if (res.code !== 0) {
    return {
      state: "error",
      detail: res.stderr.trim() || `virsh domstate exited ${res.code}`,
    };
  }
  return { state: parseDomainState(res.stdout) };
}

export async function virshStartDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await virshDomainState(runner, uri, domain, signal);
  if (current.state === "running") return;
  const res = await runVirsh(runner, uri, ["start", "--", domain], signal);
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh start failed with code ${res.code}`,
    );
  }
}

export async function virshStopDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await virshDomainState(runner, uri, domain, signal);
  if (current.state === "stopped") return;
  const res = await runVirsh(runner, uri, ["shutdown", "--", domain], signal);
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh shutdown failed with code ${res.code}`,
    );
  }
}

export async function virshDiscoverAddress(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  for (const source of ["agent", "lease", "arp"] as const) {
    const res = await runVirsh(
      runner,
      uri,
      ["domifaddr", "--source", source, "--", domain],
      signal,
    );
    if (res.code !== 0) continue;
    const ip = parseDomifaddrOutput(res.stdout);
    if (ip) return ip;
  }
  return undefined;
}

export async function virshListSnapshots(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<TargetSnapshot[]> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-list", "--domain", domain, "--name"],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-list failed with code ${res.code}`,
    );
  }
  return parseSnapshotListOutput(res.stdout);
}

export async function virshCreateSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<TargetSnapshot> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-create-as", "--domain", domain, "--name", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() ||
        `virsh snapshot-create-as failed with code ${res.code}`,
    );
  }
  return { name };
}

export async function virshRevertSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-revert", "--domain", domain, "--snapshotname", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-revert failed with code ${res.code}`,
    );
  }
}

export async function virshDeleteSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-delete", "--domain", domain, "--snapshotname", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-delete failed with code ${res.code}`,
    );
  }
}
