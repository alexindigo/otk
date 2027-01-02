// SPDX-License-Identifier: LGPL-3.0-only
import type { EnvironmentView, Process } from "@otk/contract";
import { parseJson } from "@otk/json";
import type { DiscoveredService } from "./discovery.ts";

export const LINUX_CLK_TCK = 100;
export const DEFAULT_SHELL_STALL_MS = 10 * 60 * 1000;
export const DEFAULT_PID_START_TOLERANCE_MS = 60_000;
export const CONTAINER_PROBE_TIMEOUT_MS = 5_000;

export interface ShellProbeTarget {
  id: string;
  pid?: number;
  file?: string;
}
export interface ShellProcessProbe {
  exists: boolean;
  state?: string;
  startTimeMs?: number;
}
export interface ShellFileProbe {
  exists: boolean;
  size?: number;
  mtimeMs?: number;
}
export interface ShellProbeResult {
  process?: ShellProcessProbe;
  file?: ShellFileProbe;
}
export type ShellEnvironmentProbe = (
  shells: readonly ShellProbeTarget[],
  service: DiscoveredService,
  signal: AbortSignal,
) => Promise<Map<string, ShellProbeResult>>;

/** comm is parenthesized but may itself contain spaces and parentheses. */
export function parseProcStat(
  raw: string,
): { state: string; startTicks: number } | undefined {
  const end = raw.lastIndexOf(")");
  if (end < 0) return;
  const fields = raw.slice(end + 1).trim().split(/\s+/);
  const startTicks = Number(fields[19]);
  if (!fields[0] || !Number.isFinite(startTicks) || startTicks < 0) return;
  return { state: fields[0], startTicks };
}

export function parseProcStatBootTimeSec(raw: string): number | undefined {
  const match = /^btime\s+(\d+)\s*$/m.exec(raw);
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) ? value : undefined;
}

export function procStartTimeMs(
  bootTimeSec: number,
  startTicks: number,
  clkTck: number,
): number | undefined {
  if (
    !Number.isFinite(bootTimeSec) || !Number.isFinite(startTicks) ||
    !Number.isFinite(clkTck) || clkTck <= 0
  ) return;
  return (bootTimeSec + startTicks / clkTck) * 1000;
}

export function parseProcNetTcpListenInodes(
  raw: string,
  port: number,
): Set<string> {
  const inodes = new Set<string>();
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return inodes;
  const expectedHex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const line of raw.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3].toUpperCase() !== "0A") continue;
    const sep = fields[1].lastIndexOf(":");
    if (
      sep < 0 ||
      fields[1].slice(sep + 1).toUpperCase() !== expectedHex
    ) continue;
    const inode = fields[9];
    if (/^\d+$/.test(inode) && inode !== "0") inodes.add(inode);
  }
  return inodes;
}

export function isLoopbackServiceUrl(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
      new URL(url).hostname,
    );
  } catch {
    return false;
  }
}

export function evaluateShellProcessLiveness(
  probe: ShellProcessProbe | undefined,
  shellStartedMs: number,
  toleranceMs = DEFAULT_PID_START_TOLERANCE_MS,
): "alive" | "dead" | "unknown" {
  if (!probe) return "unknown";
  if (!probe.exists || ["Z", "X", "x"].includes(probe.state ?? "")) {
    return "dead";
  }
  if (
    probe.startTimeMs !== undefined && Number.isFinite(shellStartedMs) &&
    Math.abs(probe.startTimeMs - shellStartedMs) > toleranceMs
  ) return "dead";
  return "alive";
}

export function evaluateShellStall(input: {
  sessionRunning: boolean;
  fileExists: boolean;
  lastProgressAt: number;
  now: number;
  thresholdMs?: number;
}): number | undefined {
  if (
    !input.sessionRunning && input.fileExists &&
    Number.isFinite(input.lastProgressAt) &&
    input.now - input.lastProgressAt >=
      (input.thresholdMs ?? DEFAULT_SHELL_STALL_MS)
  ) return input.lastProgressAt;
}

export function shellCommandPreview(
  command: string | undefined,
  maxLength = 160,
): string | undefined {
  const text = command?.replace(/\s+/g, " ").trim();
  if (!text || maxLength <= 0) return;
  return text.length <= maxLength ? text : text.slice(0, maxLength);
}

// A single place-local process observes every PID and output file together.
const CONTAINER_PROBE_SCRIPT = `
import json, os, sys
try:
    shells = json.load(sys.stdin)
    with open("/proc/stat") as f:
        boot = next(int(line.split()[1]) for line in f if line.startswith("btime "))
    ticks = os.sysconf("SC_CLK_TCK")
    result = {}
    for shell in shells:
        row = {}
        pid = shell.get("pid")
        if isinstance(pid, int) and pid > 1:
            try:
                with open("/proc/%d/stat" % pid) as f:
                    raw = f.read()
                fields = raw[raw.rfind(")") + 1:].split()
                row["process"] = {"exists": True, "state": fields[0],
                    "startTimeMs": (boot + int(fields[19]) / ticks) * 1000}
            except FileNotFoundError:
                row["process"] = {"exists": False}
            except Exception:
                pass
        if shell.get("file"):
            try:
                stat = os.stat(shell["file"])
                row["file"] = {"exists": True, "size": stat.st_size,
                    "mtimeMs": stat.st_mtime * 1000}
            except Exception:
                pass
        result[shell["id"]] = row
    print(json.dumps(result))
except Exception:
    print("{}")
`;

async function probeContainerShells(
  proc: Process,
  shells: readonly ShellProbeTarget[],
  signal: AbortSignal,
): Promise<Map<string, ShellProbeResult>> {
  const call = {
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(CONTAINER_PROBE_TIMEOUT_MS),
    ]),
  };
  let stdout: ReadableStream<Uint8Array> | undefined;
  let stderr: ReadableStream<Uint8Array> | undefined;
  try {
    const { handle } = await proc.run({
      argv: ["python3", "-c", CONTAINER_PROBE_SCRIPT],
      stdin: new TextEncoder().encode(JSON.stringify(shells)),
    }, call);
    ({ stdout, stderr } = await proc.output({ handle }, call));
    const [text, , exit] = await Promise.all([
      new Response(stdout).text(),
      stderr.cancel().catch(() => {}),
      proc.wait
        ? proc.wait({ handle }, call)
        : Promise.resolve({ code: 0, signal: undefined }),
    ]);
    call.signal.throwIfAborted();
    if (exit.code !== 0 || exit.signal) return new Map();
    const rows = parseJson<Record<string, ShellProbeResult>>(text);
    return new Map(
      shells.flatMap(({ id }) =>
        rows?.[id] && typeof rows[id] === "object" ? [[id, rows[id]]] : []
      ),
    );
  } catch {
    return new Map();
  } finally {
    await Promise.all([
      stdout?.cancel().catch(() => {}),
      stderr?.cancel().catch(() => {}),
    ]);
  }
}

/** A loopback address alone does not prove that service PIDs share our /proc. */
async function ownsServiceSocket(service: DiscoveredService): Promise<boolean> {
  if (
    !isLoopbackServiceUrl(service.endpoint.url) ||
    !Number.isInteger(service.pid) || service.pid <= 1
  ) return false;
  try {
    const parsed = new URL(service.endpoint.url);
    const port = Number(
      parsed.port ||
        (parsed.protocol === "http:"
          ? 80
          : parsed.protocol === "https:"
          ? 443
          : 0),
    );
    const tcp = await Deno.readTextFile("/proc/net/tcp");
    const tcp6 = await Deno.readTextFile("/proc/net/tcp6").catch((error) => {
      if (error instanceof Deno.errors.NotFound) return "";
      throw error;
    });
    const inodes = new Set([
      ...parseProcNetTcpListenInodes(tcp, port),
      ...parseProcNetTcpListenInodes(tcp6, port),
    ]);
    if (!inodes.size) return false;
    let owned = false;
    for await (const entry of Deno.readDir(`/proc/${service.pid}/fd`)) {
      const link = await Deno.readLink(`/proc/${service.pid}/fd/${entry.name}`);
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (match && inodes.has(match[1])) owned = true;
    }
    return owned;
  } catch {
    return false;
  }
}

async function probeHostShell(
  shell: ShellProbeTarget,
  boot: number,
): Promise<ShellProbeResult> {
  const result: ShellProbeResult = {};
  if (Number.isInteger(shell.pid) && shell.pid! > 1) {
    try {
      const stat = parseProcStat(
        await Deno.readTextFile(`/proc/${shell.pid}/stat`),
      );
      if (stat) {
        result.process = {
          exists: true,
          state: stat.state,
          startTimeMs: procStartTimeMs(boot, stat.startTicks, LINUX_CLK_TCK),
        };
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        result.process = { exists: false };
      }
    }
  }
  if (shell.file) {
    try {
      const stat = await Deno.stat(shell.file);
      result.file = {
        exists: true,
        size: stat.size,
        mtimeMs: stat.mtime?.getTime(),
      };
    } catch {
      // Missing/unreadable output is not evidence of a dead process.
    }
  }
  return result;
}

export function createShellEnvironmentProbe(
  environment?: () => EnvironmentView | undefined,
): ShellEnvironmentProbe {
  return async (shells, service, signal) => {
    if (signal.aborted || !shells.length) return new Map();
    const proc = environment?.()?.facets.process;
    if (proc) return await probeContainerShells(proc, shells, signal);
    if (Deno.build.os !== "linux" || !await ownsServiceSocket(service)) {
      return new Map();
    }
    try {
      const boot = parseProcStatBootTimeSec(
        await Deno.readTextFile("/proc/stat"),
      );
      if (boot === undefined) return new Map();
      const rows = await Promise.all(
        shells.map(async (shell) =>
          [shell.id, await probeHostShell(shell, boot)] as const
        ),
      );
      return signal.aborted ? new Map() : new Map(rows);
    } catch {
      return new Map();
    }
  };
}
