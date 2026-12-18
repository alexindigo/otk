// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { isAbsolute, join, normalize, relative } from "@std/path";
import type { TargetExecInput } from "@otk/target-contract";
import { createJobNonce } from "./trailer.ts";

/** Hard ceiling for encoded remote command payloads (128 KiB). */
export const SSH_MAX_COMMAND_BYTES = 128 * 1024;

export type SshPlatform = "linux" | "macos";
export type HostKeyPolicy = "strict" | "accept-new";

export interface HardenedSshArgsOptions {
  readonly host: string;
  readonly sshUser: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHostsFile?: string;
  readonly hostKeyPolicy?: HostKeyPolicy;
  readonly hostKeyAlias?: string;
  readonly remoteCommand: string;
}

const SSH_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
const SSH_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NONCE_PATTERN = /^[a-f0-9]{16,64}$/;
const JOB_ID_PATTERN = /^[a-f0-9]{8,64}$/;
const HOST_KEY_ALIAS_PATTERN =
  /^(?:[A-Za-z0-9._:-]+|\[[A-Za-z0-9._:-]+\]:[0-9]+)$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validate an SSH host, rejecting `@`, whitespace, control chars, or leading `-`. */
export function validateSshHost(host: string): string {
  if (!host) {
    throw new Error("SSH host must not be empty");
  }
  if (
    host.includes("@") ||
    /\s/.test(host) ||
    hasControlChars(host) ||
    host.startsWith("-")
  ) {
    throw new Error(`Invalid SSH host "${host}"`);
  }
  return host;
}

export function isSshHostKeyAlias(value: string): boolean {
  return HOST_KEY_ALIAS_PATTERN.test(value);
}

/** Validate an SSH login username. */
export function validateSshUser(user: string): string {
  if (!SSH_USER_PATTERN.test(user)) {
    throw new Error(`Invalid SSH user "${user}"`);
  }
  return user;
}

/** Validate a POSIX environment variable name. */
export function validateSshEnvKey(key: string): string {
  if (!SSH_ENV_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid environment variable name: ${key}`);
  }
  return key;
}

/** Validate a disk-backed absolute workspace path inside a target. */
export function validateWorkspacePath(workspace: string): string {
  if (
    !workspace || hasControlChars(workspace) || !isAbsolute(workspace)
  ) {
    throw new Error("workspace must be an absolute path inside the target");
  }
  const normalized = normalize(workspace).replace(/\/+$/, "") || "/";
  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) {
    throw new Error("workspace must be disk-backed, never under /tmp");
  }
  return normalized;
}

/** POSIX single-quote escaping. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Resolve a sync subdirectory bounded strictly inside `workspace`. */
export function resolveGuestSubdir(
  workspace: string,
  subdir?: string,
): string {
  const base = validateWorkspacePath(workspace);
  if (!subdir) return base;
  if (hasControlChars(subdir)) {
    throw new Error("sync subdir must not contain control characters");
  }
  if (isAbsolute(subdir)) {
    throw new Error("sync subdir must be relative to the target workspace");
  }
  const resolved = normalize(join(base, subdir));
  const rel = relative(base, resolved);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("sync subdir escapes the target workspace");
  }
  return resolved;
}

/** Build the minimal subprocess environment for `ssh` with `clearEnv: true`.
 *  Omits `SSH_AUTH_SOCK` whenever `sshKeyPath` is configured; preserves legacy
 *  agent fallback ONLY when `sshKeyPath` is omitted. */
export function buildSshEnv(options: {
  readonly sshKeyPath?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
} = {}): Record<string, string> {
  const readEnv = (key: string): string | undefined =>
    options.baseEnv ? options.baseEnv[key] : Deno.env.get(key);
  const env: Record<string, string> = {
    PATH: readEnv("PATH") || "/usr/bin:/bin",
  };
  const home = readEnv("HOME");
  if (home) env.HOME = home;
  if (!options.sshKeyPath) {
    const agent = readEnv("SSH_AUTH_SOCK");
    if (agent) env.SSH_AUTH_SOCK = agent;
  }
  return env;
}

/** Build hardened OpenSSH CLI arguments for non-interactive target execution. */
export function buildHardenedSshArgs(
  options: HardenedSshArgsOptions,
): string[] {
  const host = validateSshHost(options.host);
  const user = validateSshUser(options.sshUser);
  if (
    options.sshKeyPath !== undefined &&
    (!isAbsolute(options.sshKeyPath) || hasControlChars(options.sshKeyPath))
  ) {
    throw new Error("sshKeyPath must be a valid absolute path");
  }
  if (
    options.knownHostsFile !== undefined &&
    (!isAbsolute(options.knownHostsFile) ||
      hasControlChars(options.knownHostsFile))
  ) {
    throw new Error("knownHostsFile must be a valid absolute path");
  }
  if (options.port !== undefined) {
    if (
      !Number.isInteger(options.port) || options.port < 1 ||
      options.port > 65535
    ) {
      throw new Error("port must be an integer between 1 and 65535");
    }
  }

  const args: string[] = [
    "-F",
    "/dev/null",
    "-T",
    "-x",
    "-a",
    "-e",
    "none",
    "-o",
    "BatchMode=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "LogLevel=ERROR",
  ];

  if (options.sshKeyPath) {
    args.push(
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
      "-i",
      options.sshKeyPath,
    );
  }

  if (options.knownHostsFile) {
    const policy = options.hostKeyPolicy ?? "strict";
    args.push(
      "-o",
      `StrictHostKeyChecking=${policy === "strict" ? "yes" : "accept-new"}`,
      "-o",
      `UserKnownHostsFile=${options.knownHostsFile}`,
    );
  } else {
    if (options.hostKeyPolicy === "strict") {
      throw new Error("StrictHostKeyChecking=yes requires a knownHostsFile");
    }
    args.push("-o", "StrictHostKeyChecking=accept-new");
  }

  if (options.hostKeyAlias !== undefined) {
    if (!isSshHostKeyAlias(options.hostKeyAlias)) {
      throw new Error("Invalid SSH host key alias");
    }
    args.push("-o", `HostKeyAlias=${options.hostKeyAlias}`);
  }

  if (options.port !== undefined && options.port !== 22) {
    args.push("-p", String(options.port));
  }

  args.push("-l", user, "--", host, options.remoteCommand);
  return args;
}

/** Wrap a POSIX `/bin/sh` script in base64 so it executes cleanly regardless of
 *  the remote user's login shell (sh, bash, zsh, fish). Enforces < 128 KiB cap. */
export function encodeRemotePosixScript(
  script: string,
  platform: SshPlatform = "linux",
): string {
  const b64 = encodeBase64(textEncoder.encode(script));
  const decode = platform === "macos" ? "base64 -D" : "base64 -d";
  const wrapped = `exec /bin/sh -c 'eval "$(printf %s ${b64} | ${decode})"'`;
  const size = textEncoder.encode(wrapped).byteLength;
  if (size >= SSH_MAX_COMMAND_BYTES) {
    throw new Error(
      `Encoded remote command size (${size} bytes) exceeds ${SSH_MAX_COMMAND_BYTES} byte limit`,
    );
  }
  return wrapped;
}

/** Decode a script produced by `encodeRemotePosixScript` (for inspection/tests). */
export function decodeRemotePosixScript(wrapped: string): string | undefined {
  const match =
    /^exec \/bin\/sh -c 'eval "\$\(printf %s ([A-Za-z0-9+/=]+) \| base64 -[dD]\)"'$/
      .exec(wrapped);
  if (!match) return undefined;
  return textDecoder.decode(decodeBase64(match[1]));
}

/** Build the portable POSIX `set -m` remote supervisor script with stdin-EOF
 *  process-group watchdog and out-of-band `OTK-EXIT:<nonce>:<code>:<signal>` trailer. */
export function buildRemoteExecScript(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
  nonce: string,
): string {
  const base = validateWorkspacePath(workspace);
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Invalid job nonce");
  }
  if (!input.argv || input.argv.length === 0) {
    throw new Error("exec requires a non-empty argv");
  }
  if (input.cwd !== undefined && hasControlChars(input.cwd)) {
    throw new Error("cwd must not contain control characters");
  }

  // Pre-check raw argv + env byte budget before encoding.
  let payloadBytes = 0;
  for (const arg of input.argv) {
    payloadBytes += textEncoder.encode(arg).byteLength;
  }
  const envLines: string[] = [];
  if (input.env) {
    for (const [key, value] of Object.entries(input.env)) {
      validateSshEnvKey(key);
      payloadBytes += textEncoder.encode(key).byteLength +
        textEncoder.encode(value).byteLength;
      envLines.push(`export ${key}=${shellQuote(value)}`);
    }
  }
  if (payloadBytes >= SSH_MAX_COMMAND_BYTES) {
    throw new Error(
      `Command argv/env payload (${payloadBytes} bytes) exceeds ${SSH_MAX_COMMAND_BYTES} byte limit`,
    );
  }

  const tmpDir = `${base}/tmp`;
  const quotedArgv = input.argv.map(shellQuote).join(" ");
  const lines: string[] = [
    `otk_nonce=${shellQuote(nonce)}`,
    "otk_emit() {",
    '  printf \'\\nOTK-EXIT:%s:%s:%s\\n\' "$otk_nonce" "$1" "$2" >&2',
    "}",
    "otk_kill_pgrp() {",
    '  sig="$1"',
    '  pid="$2"',
    '  kill "-$sig" -- -"$pid" 2>/dev/null || kill "-$sig" -"$pid" 2>/dev/null || kill "-$sig" "$pid" 2>/dev/null || true',
    "}",
    `otk_tmp=${shellQuote(tmpDir)}`,
    'if ! mkdir -p -- "$otk_tmp"; then',
    "  otk_rc=$?",
    '  otk_emit "$otk_rc" ""',
    '  exit "$otk_rc"',
    "fi",
    'export TMPDIR="$otk_tmp"',
    ...envLines,
  ];

  if (input.cwd) {
    lines.push(
      `if ! cd -- ${shellQuote(input.cwd)}; then`,
      "  otk_rc=$?",
      '  otk_emit "$otk_rc" ""',
      '  exit "$otk_rc"',
      "fi",
    );
  }

  // Save SSH channel stdin on fd 3 so the watchdog reads real stdin EOF even
  // when POSIX non-interactive background jobs default to </dev/null.
  lines.push(
    "exec 3<&0",
    "set -m 2>/dev/null || true",
    'case "$-" in',
    "  *m*)",
    `    ${quotedArgv} </dev/null 3<&- &`,
    "    otk_child=$!",
    "    ;;",
    "  *)",
    "    if command -v setsid >/dev/null 2>&1; then",
    `      setsid ${quotedArgv} </dev/null 3<&- &`,
    "      otk_child=$!",
    "    else",
    `      ${quotedArgv} </dev/null 3<&- &`,
    "      otk_child=$!",
    "    fi",
    "    ;;",
    "esac",
    "(",
    '  otk_cat=""',
    '  otk_slp=""',
    '  trap \'if [ -n "$otk_cat" ]; then kill -TERM "$otk_cat" 2>/dev/null || true; kill -KILL "$otk_cat" 2>/dev/null || true; fi; if [ -n "$otk_slp" ]; then kill -TERM "$otk_slp" 2>/dev/null || true; kill -KILL "$otk_slp" 2>/dev/null || true; fi; exit 0\' TERM INT HUP',
    "  cat <&3 >/dev/null 2>&1 &",
    "  otk_cat=$!",
    '  wait "$otk_cat" 2>/dev/null || true',
    '  otk_cat=""',
    '  otk_kill_pgrp TERM "$otk_child"',
    "  sleep 3 &",
    "  otk_slp=$!",
    '  wait "$otk_slp" 2>/dev/null || true',
    '  otk_slp=""',
    '  otk_kill_pgrp KILL "$otk_child"',
    ") >/dev/null 2>&1 &",
    "otk_wd=$!",
    "exec 3<&-",
    'wait "$otk_child"',
    "otk_rc=$?",
    'otk_kill_pgrp TERM "$otk_wd"',
    'otk_kill_pgrp KILL "$otk_wd"',
    'otk_sig=""',
    'if [ "$otk_rc" -gt 128 ] && [ "$otk_rc" -lt 192 ]; then',
    '  otk_name=$(kill -l "$otk_rc" 2>/dev/null || true)',
    "  otk_name=${otk_name#SIG}",
    '  case "$otk_name" in',
    '    [A-Z]*[A-Z0-9]) otk_sig="SIG$otk_name" ;;',
    "  esac",
    "fi",
    'otk_emit "$otk_rc" "$otk_sig"',
    'exit "$otk_rc"',
  );

  return lines.join("\n");
}

/** Build the base64-wrapped remote exec command and its per-job nonce. */
export function buildRemoteExecCommand(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
  options: {
    readonly nonce?: string;
    readonly platform?: SshPlatform;
  } = {},
): { readonly command: string; readonly nonce: string } {
  const nonce = options.nonce ?? createJobNonce();
  const script = buildRemoteExecScript(workspace, input, nonce);
  const command = encodeRemotePosixScript(script, options.platform ?? "linux");
  return { command, nonce };
}

/** Build the staged atomic remote sync script extracting into `<workspace>/.otk-sync-<job>`. */
export function buildRemoteSyncScript(
  workspace: string,
  destination: string,
  jobID: string,
): string {
  const base = validateWorkspacePath(workspace);
  if (!JOB_ID_PATTERN.test(jobID)) {
    throw new Error("Invalid sync job ID");
  }
  const tmpDir = `${base}/tmp`;
  const stageDir = `${base}/.otk-sync-${jobID}`;
  return [
    `otk_stage=${shellQuote(stageDir)}`,
    `otk_dest=${shellQuote(destination)}`,
    `otk_ws=${shellQuote(base)}`,
    `otk_tmp=${shellQuote(tmpDir)}`,
    "otk_cleanup() {",
    '  rm -rf -- "$otk_stage" 2>/dev/null || true',
    "}",
    "trap otk_cleanup EXIT INT TERM HUP",
    'mkdir -p -- "$otk_tmp" "$otk_stage" || exit $?',
    'export TMPDIR="$otk_tmp"',
    'tar -x --no-same-owner --no-same-permissions -f - -C "$otk_stage" || exit $?',
    'if [ "$otk_dest" != "$otk_ws" ] && [ ! -e "$otk_dest" ]; then',
    '  mkdir -p -- "$(dirname -- "$otk_dest")" || exit $?',
    '  mv -- "$otk_stage" "$otk_dest" || exit $?',
    "else",
    '  mkdir -p -- "$otk_dest" || exit $?',
    '  cp -RPf "$otk_stage"/. "$otk_dest"/ || exit $?',
    "fi",
  ].join("\n");
}

/** Build the base64-wrapped remote pull command for streaming a file over stdout. */
export function buildRemotePullCommand(
  remotePath: string,
  platform: SshPlatform = "linux",
): string {
  if (!remotePath || hasControlChars(remotePath)) {
    throw new Error(
      "pull path must be a non-empty path without control characters",
    );
  }
  return encodeRemotePosixScript(
    `exec cat -- ${shellQuote(remotePath)}`,
    platform,
  );
}
