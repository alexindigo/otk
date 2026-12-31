// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { isAbsolute, join, normalize, relative } from "@std/path";
import type { TargetExecInput } from "@otk/target-contract";
import { createJobNonce } from "./trailer.ts";

/** Hard ceiling for encoded remote command payloads (128 KiB). */
export const SSH_MAX_COMMAND_BYTES = 128 * 1024;
/** Safe ceiling for Windows OpenSSH `-EncodedCommand` lines.
 *  Windows OpenSSH defaults to `cmd.exe`, whose command-line ceiling is 8,191 characters.
 *  Enforcing 8,000 chars keeps every encoded command safely runnable under the default
 *  shell without requiring a custom PowerShell DefaultShell override on the target. */
export const WINDOWS_SSH_MAX_COMMAND_CHARS = 8_000;

export type SshPlatform = "linux" | "macos" | "windows";
export type HostKeyPolicy = "strict" | "accept-new";

export interface HardenedSshArgsOptions {
  readonly host: string;
  readonly sshUser: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHostsFile?: string;
  readonly hostKeyAlias?: string;
  readonly hostKeyPolicy?: HostKeyPolicy;
  readonly remoteCommand: string;
}

const SSH_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
const SSH_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NONCE_PATTERN = /^[a-f0-9]{16,64}$/;
const JOB_ID_PATTERN = /^[a-f0-9]{8,64}$/;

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
export function validateWorkspacePath(
  workspace: string,
  platform: SshPlatform = "linux",
): string {
  if (platform === "windows") {
    if (
      !workspace || hasControlChars(workspace) ||
      !/^[A-Za-z]:[\\/]/.test(workspace)
    ) {
      throw new Error(
        "workspace must be a Windows drive-rooted absolute path (e.g. C:/Users/tester/work)",
      );
    }
    const drive = workspace[0];
    const rest = workspace.slice(2);
    const segments: string[] = [];
    for (const part of rest.split(/[\\/]+/)) {
      if (!part || part === ".") continue;
      if (part === "..") {
        throw new Error("workspace must not contain '..' segments");
      }
      segments.push(part);
    }
    return segments.length > 0
      ? `${drive}:/${segments.join("/")}`
      : `${drive}:/`;
  }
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

/** PowerShell single-quote escaping (doubles ASCII and Unicode single-quote delimiters). */
export function psQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
}

/** Escape a single native Windows argument per Microsoft `CommandLineToArgvW` /
 *  MSVC CRT parsing rules, preserving empty strings, whitespace, backslashes,
 *  and embedded double quotes without PowerShell 5.1 splat mangling. */
export function quoteWindowsCommandLineArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += "\\".repeat(backslashes * 2);
  }
  out += '"';
  return out;
}

const WINDOWS_BATCH_UNSAFE_PATTERN = /[\0\r\n%"]/;
const WINDOWS_BATCH_QUOTE_PATTERN = /[ \t\v&|<>^();,=!']/;

/** Escape a single argument for Windows `.cmd`/`.bat` batch-file execution
 *  (mitigating CVE-2024-24576 / BatBadBut). Rejects characters that cannot be
 *  safely represented across `cmd.exe` parsing (`\0`, `\r`, `\n`, `%`, `"`),
 *  and wraps empty, whitespace, or `cmd.exe`-metacharacter arguments in `"..."`
 *  so `&|<>^();,=!` remain strictly literal. */
export function quoteWindowsBatchArg(arg: string): string {
  if (WINDOWS_BATCH_UNSAFE_PATTERN.test(arg)) {
    throw new Error(
      "Windows batch (.cmd/.bat) target cannot safely receive arguments containing NUL, CR/LF, '%', or '\"'",
    );
  }
  if (arg.length === 0) return '""';
  if (WINDOWS_BATCH_QUOTE_PATTERN.test(arg)) {
    return `"${arg}"`;
  }
  return arg;
}

export type WindowsBatchArgsResult =
  | { readonly ok: true; readonly line: string }
  | { readonly ok: false; readonly error: string };

/** Format an argument vector for a Windows `.cmd`/`.bat` target, failing closed
 *  if any argument contains `cmd.exe` breakout characters (`\0`, `\r`, `\n`, `%`, `"`). */
export function formatWindowsBatchArgs(
  args: readonly string[],
): WindowsBatchArgsResult {
  const quoted: string[] = [];
  for (const arg of args) {
    try {
      quoted.push(quoteWindowsBatchArg(arg));
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error
          ? error.message
          : "Unsafe argument for Windows batch (.cmd/.bat) target",
      };
    }
  }
  return { ok: true, line: quoted.join(" ") };
}

/** Resolve a sync subdirectory bounded strictly inside `workspace`. */
export function resolveGuestSubdir(
  workspace: string,
  subdir?: string,
  platform: SshPlatform = "linux",
): string {
  const base = validateWorkspacePath(workspace, platform);
  if (!subdir) return base;
  if (hasControlChars(subdir)) {
    throw new Error("sync subdir must not contain control characters");
  }
  if (platform === "windows") {
    if (/^[A-Za-z]:/.test(subdir) || /^[\\/]/.test(subdir)) {
      throw new Error("sync subdir must be relative to the target workspace");
    }
    const relParts: string[] = [];
    for (const part of subdir.split(/[\\/]+/)) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (relParts.length === 0) {
          throw new Error("sync subdir escapes the target workspace");
        }
        relParts.pop();
      } else {
        relParts.push(part);
      }
    }
    if (relParts.length === 0) return base;
    const prefix = base.endsWith("/") ? base : `${base}/`;
    return `${prefix}${relParts.join("/")}`;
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
    const alias = validateSshHost(options.hostKeyAlias);
    args.push("-o", `HostKeyAlias=${alias}`);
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

/** Encode a PowerShell 5.1 script as UTF-16LE `-EncodedCommand`, enforcing
 *  `WINDOWS_SSH_MAX_COMMAND_CHARS` (8,000 chars, under Windows OpenSSH's default
 *  `cmd.exe` 8,191-char command-line limit). */
export function encodeRemotePowerShellScript(script: string): string {
  const bytes = new Uint8Array(script.length * 2);
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = code >>> 8;
  }
  const b64 = encodeBase64(bytes);
  const wrapped =
    `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${b64}`;
  if (wrapped.length > WINDOWS_SSH_MAX_COMMAND_CHARS) {
    throw new Error(
      `Encoded PowerShell command length (${wrapped.length} chars) exceeds ${WINDOWS_SSH_MAX_COMMAND_CHARS} char Windows OpenSSH cmd.exe limit`,
    );
  }
  return wrapped;
}

/** Decode a script produced by `encodeRemotePowerShellScript` (for inspection/tests). */
export function decodeRemotePowerShellScript(
  wrapped: string,
): string | undefined {
  const match =
    /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/
      .exec(wrapped);
  if (!match) return undefined;
  return new TextDecoder("utf-16le").decode(decodeBase64(match[1]));
}

/** Build the portable POSIX `set -m` remote supervisor script with stdin-EOF
 *  process-group watchdog and out-of-band `OTK-EXIT:<nonce>:<code>:<signal>` trailer. */
export function buildRemoteExecScript(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
  nonce: string,
  prepareWorkspaceTmp = true,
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
  const workspaceTmp = prepareWorkspaceTmp
    ? [
      `otk_tmp=${shellQuote(tmpDir)}`,
      'if ! mkdir -p -- "$otk_tmp"; then',
      "  otk_rc=$?",
      '  otk_emit "$otk_rc" ""',
      '  exit "$otk_rc"',
      "fi",
      'export TMPDIR="$otk_tmp"',
    ]
    : [];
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
    ...workspaceTmp,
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

/** Build a PowerShell 5.1 remote exec script with workspace tmp dir, env vars,
 *  and the exact `\nOTK-EXIT:<nonce>:<rc>:\n` stderr trailer. */
export function buildRemoteWindowsExecScript(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
  nonce: string,
  prepareWorkspaceTmp = true,
): string {
  const base = validateWorkspacePath(workspace, "windows");
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Invalid job nonce");
  }
  if (!input.argv || input.argv.length === 0) {
    throw new Error("exec requires a non-empty argv");
  }
  if (input.cwd !== undefined && hasControlChars(input.cwd)) {
    throw new Error("cwd must not contain control characters");
  }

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
      envLines.push(`  $env:${key} = ${psQuote(value)}`);
    }
  }
  if (payloadBytes >= SSH_MAX_COMMAND_BYTES) {
    throw new Error(
      `Command argv/env payload (${payloadBytes} bytes) exceeds ${SSH_MAX_COMMAND_BYTES} byte limit`,
    );
  }

  const tmpDir = base.endsWith("/") ? `${base}tmp` : `${base}/tmp`;
  const workspaceTmpLines = prepareWorkspaceTmp
    ? [
      `  $otk_tmp = ${psQuote(tmpDir)}`,
      "  New-Item -ItemType Directory -Force -Path $otk_tmp | Out-Null",
      "  $env:TMP = $otk_tmp",
      "  $env:TEMP = $otk_tmp",
      "  $env:TMPDIR = $otk_tmp",
    ]
    : [];
  const cwdLines = input.cwd
    ? [`  Set-Location -LiteralPath ${psQuote(input.cwd)}`]
    : [];
  const [cmd, ...restArgs] = input.argv;
  const quotedArgs = restArgs.map(psQuote).join(", ");
  const nativeArgsLine = restArgs.map(quoteWindowsCommandLineArg).join(" ");
  const batchArgs = formatWindowsBatchArgs(restArgs);
  const batchBranchLines = batchArgs.ok
    ? [`      $otk_native_args = ${psQuote(batchArgs.line)}`]
    : [
      `      [Console]::Error.WriteLine(${psQuote(batchArgs.error)})`,
      "      $otk_rc = 126",
    ];

  return [
    "$ErrorActionPreference = 'Stop'",
    `$otk_nonce = ${psQuote(nonce)}`,
    "$otk_rc = 0",
    "try {",
    ...workspaceTmpLines,
    ...envLines,
    ...cwdLines,
    `  $otk_cmd = ${psQuote(cmd)}`,
    "  $otk_ci = Get-Command -Name $otk_cmd -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if ($otk_ci -and $otk_ci.CommandType -eq 'Application') {",
    "    $otk_native_args = $null",
    "    if ($otk_ci.Source -match '\\.(cmd|bat)$') {",
    ...batchBranchLines,
    "    } else {",
    `      $otk_native_args = ${psQuote(nativeArgsLine)}`,
    "    }",
    "    if ($null -ne $otk_native_args) {",
    "      $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "      $psi.FileName = $otk_ci.Source",
    "      $psi.Arguments = $otk_native_args",
    "      $psi.WorkingDirectory = (Get-Location).ProviderPath",
    "      $psi.UseShellExecute = $false",
    "      $p = [System.Diagnostics.Process]::Start($psi)",
    "      $p.WaitForExit()",
    "      $otk_rc = $p.ExitCode",
    "    }",
    "  } else {",
    `    $otk_args = @(${quotedArgs})`,
    "    $ErrorActionPreference = 'Continue'",
    "    $global:LASTEXITCODE = $null",
    "    & $otk_cmd @otk_args",
    "    $otk_ok = $?",
    "    if (-not $otk_ok) {",
    "      if ($null -ne $global:LASTEXITCODE -and [int]$global:LASTEXITCODE -ne 0) {",
    "        $otk_rc = [int]$global:LASTEXITCODE",
    "      } else {",
    "        $otk_rc = 1",
    "      }",
    "    } elseif ($null -ne $global:LASTEXITCODE) {",
    "      $otk_rc = [int]$global:LASTEXITCODE",
    "    } else {",
    "      $otk_rc = 0",
    "    }",
    "  }",
    "} catch {",
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    "  if ($null -ne $global:LASTEXITCODE -and [int]$global:LASTEXITCODE -ne 0) {",
    "    $otk_rc = [int]$global:LASTEXITCODE",
    "  } else {",
    "    $otk_rc = 1",
    "  }",
    "} finally {",
    "  $otk_emit_rc = $otk_rc",
    "  if ($otk_emit_rc -lt 0 -or $otk_emit_rc -gt 255) {",
    "    $otk_emit_rc = ($otk_rc -band 255)",
    "    if ($otk_rc -ne 0 -and $otk_emit_rc -eq 0) { $otk_emit_rc = 1 }",
    "  }",
    '  [Console]::Error.Write("`nOTK-EXIT:${otk_nonce}:${otk_emit_rc}:`n")',
    "  [Console]::Error.Flush()",
    "}",
    "exit $otk_rc",
  ].join("\n");
}

/** Build the encoded remote exec command and its per-job nonce. */
export function buildRemoteExecCommand(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
  options: {
    readonly nonce?: string;
    readonly platform?: SshPlatform;
    readonly prepareWorkspaceTmp?: boolean;
  } = {},
): { readonly command: string; readonly nonce: string } {
  const nonce = options.nonce ?? createJobNonce();
  const platform = options.platform ?? "linux";
  if (platform === "windows") {
    const script = buildRemoteWindowsExecScript(
      workspace,
      input,
      nonce,
      options.prepareWorkspaceTmp,
    );
    return { command: encodeRemotePowerShellScript(script), nonce };
  }
  const script = buildRemoteExecScript(
    workspace,
    input,
    nonce,
    options.prepareWorkspaceTmp,
  );
  const command = encodeRemotePosixScript(script, platform);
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

/** Build the binary-safe Windows PowerShell staged tar.exe sync script. */
export function buildRemoteWindowsSyncScript(
  workspace: string,
  destination: string,
  jobID: string,
): string {
  const base = validateWorkspacePath(workspace, "windows");
  if (!JOB_ID_PATTERN.test(jobID)) {
    throw new Error("Invalid sync job ID");
  }
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const tmpDir = `${prefix}tmp`;
  const stageDir = `${prefix}.otk-sync-${jobID}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$otk_ws = ${psQuote(base)}`,
    `$otk_dest = ${psQuote(destination)}`,
    `$otk_tmp = ${psQuote(tmpDir)}`,
    `$otk_stage = ${psQuote(stageDir)}`,
    "New-Item -ItemType Directory -Force -Path $otk_tmp, $otk_stage | Out-Null",
    "$env:TMP = $otk_tmp",
    "$env:TEMP = $otk_tmp",
    "$env:TMPDIR = $otk_tmp",
    "try {",
    "  $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "  $psi.FileName = 'tar.exe'",
    `  $psi.Arguments = ('-x --no-same-owner --no-same-permissions -f - -C "' + $otk_stage.Replace('"', '\\"') + '"')`,
    "  $psi.UseShellExecute = $false",
    "  $psi.RedirectStandardInput = $true",
    "  $p = [System.Diagnostics.Process]::Start($psi)",
    "  $inStream = [Console]::OpenStandardInput()",
    "  try {",
    "    $inStream.CopyTo($p.StandardInput.BaseStream)",
    "  } finally {",
    "    $p.StandardInput.BaseStream.Close()",
    "  }",
    "  $p.WaitForExit()",
    "  if ($p.ExitCode -ne 0) { exit $p.ExitCode }",
    "  if (($otk_dest -ne $otk_ws) -and (-not (Test-Path -LiteralPath $otk_dest))) {",
    "    $parent = Split-Path -Parent $otk_dest",
    "    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }",
    "    Move-Item -LiteralPath $otk_stage -Destination $otk_dest",
    "  } else {",
    "    [System.IO.Directory]::CreateDirectory($otk_dest) | Out-Null",
    "    $stageRoot = [System.IO.Path]::GetFullPath($otk_stage)",
    "    foreach ($dir in [System.IO.Directory]::EnumerateDirectories($stageRoot, '*', [System.IO.SearchOption]::AllDirectories)) {",
    "      $rel = $dir.Substring($stageRoot.Length).TrimStart('\\', '/')",
    "      [System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($otk_dest, $rel)) | Out-Null",
    "    }",
    "    foreach ($file in [System.IO.Directory]::EnumerateFiles($stageRoot, '*', [System.IO.SearchOption]::AllDirectories)) {",
    "      $rel = $file.Substring($stageRoot.Length).TrimStart('\\', '/')",
    "      $target = [System.IO.Path]::Combine($otk_dest, $rel)",
    "      $targetParent = [System.IO.Path]::GetDirectoryName($target)",
    "      if ($targetParent) { [System.IO.Directory]::CreateDirectory($targetParent) | Out-Null }",
    "      [System.IO.File]::Copy($file, $target, $true)",
    "    }",
    "  }",
    "} finally {",
    "  if (Test-Path -LiteralPath $otk_stage) {",
    "    Remove-Item -LiteralPath $otk_stage -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
  ].join("\n");
}

/** Build the encoded remote pull command for streaming a file over stdout. */
export function buildRemotePullCommand(
  remotePath: string,
  platform: SshPlatform = "linux",
): string {
  if (!remotePath || hasControlChars(remotePath)) {
    throw new Error(
      "pull path must be a non-empty path without control characters",
    );
  }
  if (platform === "windows") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$otk_path = ${psQuote(remotePath)}`,
      "$fs = [System.IO.File]::OpenRead($otk_path)",
      "try {",
      "  $out = [Console]::OpenStandardOutput()",
      "  $fs.CopyTo($out)",
      "  $out.Flush()",
      "} finally {",
      "  $fs.Dispose()",
      "}",
    ].join("\n");
    return encodeRemotePowerShellScript(script);
  }
  return encodeRemotePosixScript(
    `exec cat -- ${shellQuote(remotePath)}`,
    platform,
  );
}
