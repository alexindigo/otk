// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, join, resolve, SEPARATOR } from "@std/path";
import { TargetError } from "@otk/target-contract";

/** Host-side environment variables allowed to be referenced via `env:<VAR_NAME>`. */
export const DEFAULT_ALLOWED_SECRET_ENV_VARS: ReadonlySet<string> = new Set([
  "DIGITALOCEAN_ACCESS_TOKEN",
  "DO_API_TOKEN",
  "PROXMOX_API_TOKEN",
  "PVE_API_TOKEN",
  "OTK_TARGET_SECRET",
]);

/** Upper bound on secret file size read from `~/.config/otk/secrets/<name>`. */
export const MAX_SECRET_FILE_BYTES = 16 * 1024;

const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;
const SECRET_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REF_LENGTH = 160;

export type ParsedTargetSecretRef =
  | { readonly kind: "env"; readonly name: string }
  | { readonly kind: "file"; readonly name: string };

export interface ParseTargetSecretRefOptions {
  readonly allowedEnvVars?: ReadonlySet<string> | readonly string[];
}

export interface ResolveTargetSecretOptions
  extends ParseTargetSecretRefOptions {
  /** Override secrets directory (defaults to `~/.config/otk/secrets`). */
  readonly secretsDir?: string;
  /** Override environment lookup (defaults to `Deno.env.get`). */
  readonly getEnv?: (name: string) => string | undefined;
  /** Override maximum secret file byte size (defaults to `MAX_SECRET_FILE_BYTES`). */
  readonly maxBytes?: number;
}

function toAllowedSet(
  allowed?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> {
  if (!allowed) return DEFAULT_ALLOWED_SECRET_ENV_VARS;
  return allowed instanceof Set ? allowed : new Set(allowed);
}

/** Resolve the default host secrets directory (`~/.config/otk/secrets`). */
export function defaultSecretsDir(
  getEnv: (name: string) => string | undefined = (name) => Deno.env.get(name),
): string {
  const home = getEnv("HOME")?.trim();
  if (!home || !isAbsolute(home)) {
    throw new TargetError(
      "secret_unavailable",
      "Host HOME directory is unavailable for secret resolution",
      { status: 500 },
    );
  }
  return join(home, ".config", "otk", "secrets");
}

/**
 * Validate and parse a host-side compute-target secret reference.
 *
 * Accepts ONLY:
 * - `env:<VAR_NAME>` where `<VAR_NAME>` is explicitly allowlisted
 * - `file:<name>` where `<name>` is a plain filename strictly under `~/.config/otk/secrets/`
 *
 * Never echoes the raw input in errors so accidentally pasted tokens never leak.
 */
export function parseTargetSecretRef(
  ref: unknown,
  options?: ParseTargetSecretRefOptions,
): ParsedTargetSecretRef {
  if (typeof ref !== "string") {
    throw new TargetError(
      "invalid_secret_ref",
      "Secret reference must be a string",
      { status: 400 },
    );
  }
  if (
    ref.length === 0 || ref.length > MAX_REF_LENGTH || /[\s\0]/.test(ref)
  ) {
    throw new TargetError(
      "invalid_secret_ref",
      "Secret reference must use 'env:<VAR_NAME>' or 'file:<name>'",
      { status: 400 },
    );
  }

  if (ref.startsWith("env:")) {
    const name = ref.slice(4);
    if (!ENV_VAR_PATTERN.test(name)) {
      throw new TargetError(
        "invalid_secret_ref",
        "Environment secret reference must match 'env:<UPPER_SNAKE_NAME>'",
        { status: 400 },
      );
    }
    const allowed = toAllowedSet(options?.allowedEnvVars);
    if (!allowed.has(name)) {
      throw new TargetError(
        "invalid_secret_ref",
        "Referenced environment variable is not allowlisted for target secrets",
        { status: 400 },
      );
    }
    return { kind: "env", name };
  }

  if (ref.startsWith("file:")) {
    const name = ref.slice(5);
    if (
      !SECRET_FILE_NAME_PATTERN.test(name) ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\")
    ) {
      throw new TargetError(
        "invalid_secret_ref",
        "File secret reference must be a simple filename under ~/.config/otk/secrets/",
        { status: 400 },
      );
    }
    return { kind: "file", name };
  }

  throw new TargetError(
    "invalid_secret_ref",
    "Secret reference must use 'env:<VAR_NAME>' or 'file:<name>'",
    { status: 400 },
  );
}

/** Return whether `ref` is a syntactically valid, allowlisted secret reference. */
export function isValidTargetSecretRef(
  ref: unknown,
  options?: ParseTargetSecretRefOptions,
): boolean {
  try {
    parseTargetSecretRef(ref, options);
    return true;
  } catch {
    return false;
  }
}

async function readBoundedFile(
  file: Deno.FsFile,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const buf = new Uint8Array(4096);
  while (true) {
    const n = await file.read(buf);
    if (n === null) break;
    total += n;
    if (total > maxBytes) {
      throw new TargetError(
        "secret_too_large",
        "Referenced secret file exceeds maximum allowed size",
        { status: 500 },
      );
    }
    chunks.push(buf.slice(0, n));
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Resolve a host-side secret reference (`env:<VAR_NAME>` or `file:<name>`).
 *
 * File references are strictly confined to `secretsDir` (`~/.config/otk/secrets/`),
 * verified via `lstat`, `realPath`, and open-fd `stat` (`dev`/`ino` match, regular
 * non-symlink file, exact `0600` mode, bounded size). Errors NEVER echo file
 * contents or secret values.
 */
export async function resolveTargetSecret(
  ref: string,
  options?: ResolveTargetSecretOptions,
): Promise<string> {
  const parsed = parseTargetSecretRef(ref, options);
  const getEnv = options?.getEnv ?? ((name: string) => Deno.env.get(name));

  if (parsed.kind === "env") {
    const raw = getEnv(parsed.name);
    const trimmed = raw?.trim();
    if (!trimmed) {
      throw new TargetError(
        "secret_unavailable",
        "Referenced secret environment variable is not set",
        { status: 500 },
      );
    }
    return trimmed;
  }

  const maxBytes = options?.maxBytes ?? MAX_SECRET_FILE_BYTES;
  const dir = options?.secretsDir ?? defaultSecretsDir(getEnv);
  if (!isAbsolute(dir)) {
    throw new TargetError(
      "secret_unavailable",
      "Secrets directory must be an absolute path",
      { status: 500 },
    );
  }

  let dirStat: Deno.FileInfo;
  try {
    dirStat = await Deno.lstat(dir);
  } catch {
    throw new TargetError(
      "secret_unavailable",
      "Secrets directory is not available",
      { status: 500 },
    );
  }
  if (dirStat.isSymlink || !dirStat.isDirectory) {
    throw new TargetError(
      "secret_insecure_path",
      "Secrets directory must be a non-symlink directory",
      { status: 500 },
    );
  }

  const resolvedDir = resolve(dir);
  const candidate = resolve(resolvedDir, parsed.name);
  const prefix = resolvedDir.endsWith(SEPARATOR)
    ? resolvedDir
    : resolvedDir + SEPARATOR;
  if (!candidate.startsWith(prefix)) {
    throw new TargetError(
      "secret_insecure_path",
      "Referenced secret escapes the secrets directory",
      { status: 400 },
    );
  }

  let fileLstat: Deno.FileInfo;
  try {
    fileLstat = await Deno.lstat(candidate);
  } catch {
    throw new TargetError(
      "secret_unavailable",
      "Referenced secret file is not available",
      { status: 500 },
    );
  }
  if (fileLstat.isSymlink) {
    throw new TargetError(
      "secret_insecure_path",
      "Referenced secret file must not be a symlink",
      { status: 500 },
    );
  }
  if (!fileLstat.isFile) {
    throw new TargetError(
      "secret_insecure_path",
      "Referenced secret must be a regular file",
      { status: 500 },
    );
  }
  if (fileLstat.mode !== null && (fileLstat.mode & 0o777) !== 0o600) {
    throw new TargetError(
      "secret_insecure_permissions",
      "Referenced secret file must have 0600 permissions",
      { status: 500 },
    );
  }
  if (fileLstat.size > maxBytes) {
    throw new TargetError(
      "secret_too_large",
      "Referenced secret file exceeds maximum allowed size",
      { status: 500 },
    );
  }

  let realDir: string;
  let realCandidate: string;
  try {
    realDir = await Deno.realPath(resolvedDir);
    realCandidate = await Deno.realPath(candidate);
  } catch {
    throw new TargetError(
      "secret_unavailable",
      "Referenced secret file could not be verified",
      { status: 500 },
    );
  }
  if (realCandidate !== join(realDir, parsed.name)) {
    throw new TargetError(
      "secret_insecure_path",
      "Referenced secret file resolved outside the secrets directory",
      { status: 500 },
    );
  }

  let handle: Deno.FsFile;
  try {
    handle = await Deno.open(candidate, { read: true });
  } catch {
    throw new TargetError(
      "secret_unavailable",
      "Referenced secret file could not be opened",
      { status: 500 },
    );
  }

  try {
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile ||
      (fileLstat.ino !== null && fdStat.ino !== fileLstat.ino) ||
      (fileLstat.dev !== null && fdStat.dev !== fileLstat.dev)
    ) {
      throw new TargetError(
        "secret_insecure_path",
        "Referenced secret file changed during verification",
        { status: 500 },
      );
    }
    if (fdStat.mode !== null && (fdStat.mode & 0o777) !== 0o600) {
      throw new TargetError(
        "secret_insecure_permissions",
        "Referenced secret file must have 0600 permissions",
        { status: 500 },
      );
    }
    if (fdStat.size > maxBytes) {
      throw new TargetError(
        "secret_too_large",
        "Referenced secret file exceeds maximum allowed size",
        { status: 500 },
      );
    }

    const bytes = await readBoundedFile(handle, maxBytes);
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      .trim();
    if (!value) {
      throw new TargetError(
        "secret_unavailable",
        "Referenced secret file is empty",
        { status: 500 },
      );
    }
    return value;
  } catch (error) {
    if (error instanceof TargetError) throw error;
    throw new TargetError(
      "secret_unavailable",
      "Referenced secret file could not be read",
      { status: 500 },
    );
  } finally {
    handle.close();
  }
}
