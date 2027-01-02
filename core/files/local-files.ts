// SPDX-License-Identifier: LGPL-3.0-only
import {
  basename,
  dirname,
  extname,
  fromFileUrl,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "@std/path/posix";
import { encodeBase64 } from "@std/encoding/base64";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { fileLanguage } from "@otk/content";
import { HarnessError } from "@otk/harness";
import {
  type FileFact,
  type FilePreview,
  type InlineImageFact,
  type InlineImageReason,
  MAX_LOCAL_FILE_BYTES,
  MAX_PATH_CHARS,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  MAX_STAT_PATHS,
  OperationFailure,
} from "@otk/protocol";
import type { ImageRoots } from "./image-roots.ts";
import {
  mightBeSvg,
  rasterSize,
  rasterType,
  svgSize,
} from "./image-headers.ts";

const CONTROL = /\p{Cc}/u;
// Existence is not permission to disclose. Check both aliases and targets.
const CREDENTIALS =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.local\/share\/keyrings|\.config\/(?:op|gh))(?:\/|$)|(?:^|\/)(?:\.envrc|\.env(?:\..*)?|\.netrc|\.pgpass|\.git-credentials|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx|kdbx))(?:\/|$)/i;
const IMAGE_EXTENSION = /^\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const SNIFF_BYTES = 1024;
const STAT_MS = 1000;
const HEADER_BYTES = 256 * 1024;
export type ImageLimits = { maxbytes: number; maxpixels: number };
export type ContainerHomeMapping = {
  readonly privateHome: string;
  readonly mounts: readonly string[];
};
export type LocalFileBytes =
  | {
    bytes: Uint8Array<ArrayBuffer>;
    mime: string;
    name: string;
    resolved: string;
    logicalPath: string;
    etag: string;
  }
  | { reason: "outside" | "denied" | "missing" | "too-large" | "binary" };

function inspectImage(bytes: Uint8Array, limits: ImageLimits) {
  let mime = rasterType(bytes);
  const dimensions = mime
    ? rasterSize(bytes.subarray(0, HEADER_BYTES), mime)
    : svgSize(asText(bytes) ?? "");
  if (!mime && dimensions) mime = "image/svg+xml";
  if (
    !mime || !dimensions ||
    dimensions.some((value) => !Number.isFinite(value) || value <= 0)
  ) {
    return { reason: "not-image" as const };
  }
  const [width, height] = dimensions;
  if (width * height > limits.maxpixels) {
    return {
      reason: "too-many-pixels" as const,
      width,
      height,
      limit: limits.maxpixels,
    };
  }
  return { mime, width, height };
}

export async function attachmentImageBytes(
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  limits: ImageLimits,
) {
  const unavailable = (reason: InlineImageReason) => ({
    fact: { path: "", status: "unavailable" as const, reason },
  });
  if (bytes.length > limits.maxbytes) return unavailable("too-large");
  const inspection = inspectImage(bytes, limits);
  if (inspection.reason) return unavailable(inspection.reason);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const etag = `"${
    Array.from(
      new Uint8Array(hash),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("")
  }"`;
  const fact: ImageGood = {
    path: "",
    status: "image",
    resolved: "",
    name,
    ...inspection,
    size: bytes.length,
  };
  return { fact, bytes, etag };
}
type ImageGood = Extract<InlineImageFact, { status: "image" }>;
type ImageUnavailable = Extract<InlineImageFact, { status: "unavailable" }>;

export function validateLocalPath(path: string) {
  if (!path || path.length > MAX_PATH_CHARS || CONTROL.test(path)) {
    throw new HarnessError("params", "Invalid local file path");
  }
}

function lexicalPath(path: string, home: string, directory: string) {
  if (path.startsWith("~")) {
    if (!isAbsolute(home) || (path !== "~" && !path.startsWith("~/"))) return;
    return resolve(home, "." + path.slice(1));
  }
  if (/^file:/i.test(path)) {
    if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(path)) return;
    try {
      const url = new URL(path);
      if (url.hostname || url.search || url.hash) return;
      const decoded = fromFileUrl(url);
      if (CONTROL.test(decoded) || decoded.startsWith("//")) return;
      return resolve(decoded);
    } catch {
      return;
    }
  }
  if (path.startsWith("//") || /^[a-z][a-z0-9+.\-]*:/i.test(path)) return;
  if (isAbsolute(path)) return resolve(path);
  if (isAbsolute(directory)) return resolve(directory, path);
}

const inside = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? root : root + "/");

export function mapContainerPath(
  logical: string,
  home: string,
  mapping?: ContainerHomeMapping,
): string {
  if (!mapping || !isAbsolute(home)) return logical;
  const cleanHome = normalize(home);
  if (mapping.mounts.some((mount) => inside(logical, normalize(mount)))) {
    return logical;
  }
  if (inside(logical, cleanHome)) {
    const rel = relative(cleanHome, logical);
    return rel
      ? join(mapping.privateHome, rel)
      : normalize(mapping.privateHome);
  }
  return logical;
}

export function mapContainerRoots(
  roots: readonly string[],
  home: string,
  mapping?: ContainerHomeMapping,
): string[] {
  const mapped = new Set<string>();
  for (const root of roots) {
    mapped.add(mapContainerPath(root, home, mapping));
  }
  return [...mapped];
}
const longestRoot = (path: string, roots: readonly string[]) =>
  roots.reduce<string | undefined>(
    (longest, root) =>
      inside(path, root) && root.length > (longest?.length ?? 0)
        ? root
        : longest,
    undefined,
  );
export function matchAllowedRoots(
  target: { lexical: string; hostPath: string; real: string },
  roots: {
    lexical: readonly string[];
    hostLexical: readonly string[];
    canonical: readonly string[];
  },
):
  | { lexicalRoot: string; hostLexicalRoot: string; canonicalRoot: string }
  | undefined {
  const lexicalRoot = longestRoot(target.lexical, roots.lexical);
  const hostLexicalRoot = longestRoot(target.hostPath, roots.hostLexical);
  const canonicalRoot = longestRoot(target.real, roots.canonical);
  if (!lexicalRoot || !hostLexicalRoot || !canonicalRoot) return undefined;
  return { lexicalRoot, hostLexicalRoot, canonicalRoot };
}
const hidden = (path: string, root: string) =>
  relative(root, path).split("/").some((segment) => segment.startsWith("."));
const realPath = (path: string) => Deno.realPath(path).catch(() => undefined);
async function resolveRoots(roots: readonly string[]): Promise<string[]> {
  const explicitRoot = roots.includes("/");
  return (await Promise.all(roots.map(realPath))).filter((
    root,
  ): root is string => root !== undefined && (root !== "/" || explicitRoot));
}
type Scope = { roots: readonly string[]; deny: readonly string[] };
type Target = {
  lexical: string;
  hostPath: string;
  real: string;
  info: Deno.FileInfo;
};
type PreviewRoots = {
  lexical: readonly string[];
  hostLexical: readonly string[];
  canonical: Promise<string[]>;
};
const permitted = (path: string, scope: Scope) =>
  !CONTROL.test(path) &&
  !CREDENTIALS.test(path) && !scope.deny.some((root) => inside(path, root));
const contained = (path: string, scope: Scope) =>
  permitted(path, scope) &&
  scope.roots.some((root) => inside(path, root));

/** Linux exposes the opened dentry, not a second lookup of the requested name. */
async function descriptorPath(fd: number, signal?: AbortSignal) {
  if (Deno.build.os !== "linux") return;
  const proc = `/proc/${Deno.pid}/fd/${fd}`;
  let path: string;
  try {
    path = await Deno.readLink(proc);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotCapable)) return;
    // Deno gates procfs behind --allow-all. The shipped Linux service already
    // has run permission; ask the system utility only about this held fd.
    const result = await new Deno.Command("/usr/bin/readlink", {
      args: ["--zero", "--", proc],
      clearEnv: true,
      stdin: "null",
      stderr: "null",
      signal,
    }).output();
    if (!result.success || result.stdout.at(-1) !== 0) return;
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      result.stdout.subarray(0, -1),
    );
  }
  // The kernel's deleted marker is ambiguous with a literal filename.
  if (isAbsolute(path) && !path.endsWith(" (deleted)")) return path;
}

async function withinFactDeadline<T>(
  path: string,
  signal: AbortSignal | undefined,
  readFact: (active: AbortSignal) => Promise<T>,
): Promise<T | { path: string; status: "unknown" }> {
  const deadline = new AbortController();
  const active = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal;
  active.throwIfAborted();
  const timeout = new Promise<{ path: string; status: "unknown" }>(
    (resolve, reject) => {
      active.addEventListener("abort", () => {
        if (signal?.aborted) reject(signal.reason);
        else resolve({ path, status: "unknown" });
      }, { once: true });
    },
  );
  const timer = setTimeout(() => deadline.abort(), STAT_MS);
  try {
    return await Promise.race([readFact(active), timeout]);
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

/** Approve the opened object before reading bytes, not just the requested name. */
async function read(
  target: Target,
  scope: Scope,
  limit: number,
  signal: AbortSignal | undefined,
  once = false,
) {
  signal?.throwIfAborted();
  const handle = await open(
    target.real,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() || target.info.dev === null || target.info.ino === null ||
      info.dev !== BigInt(target.info.dev) ||
      info.ino !== BigInt(target.info.ino)
    ) return;
    const opened = await descriptorPath(handle.fd, signal);
    if (opened !== target.real || !contained(opened, scope)) return;
    signal?.throwIfAborted();
    return {
      bytes: await boundedBytes(handle, limit, signal, once),
      size: Number(info.size),
      witness: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`,
    };
  } finally {
    await handle.close();
  }
}

async function boundedBytes(
  handle: FileHandle,
  limit: number,
  signal?: AbortSignal,
  once = false,
) {
  const bytes = new Uint8Array(limit);
  let offset = 0;
  while (offset < limit) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      limit - offset,
      offset,
    );
    offset += bytesRead;
    if (once || !bytesRead) break;
  }
  signal?.throwIfAborted();
  return bytes.subarray(0, offset);
}

function asText(bytes: Uint8Array, partial = false) {
  if (bytes.includes(0)) return;
  try {
    // Streaming decode discards only a valid incomplete trailing sequence.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: partial,
    });
  } catch {
    return;
  }
}

/** Web MIME selection never changes the shared read or filesystem boundary. */
function webAssetMime(
  extension: string,
  bytes: Uint8Array,
): string | undefined {
  const fonts: Record<string, [string, readonly number[]]> = {
    ".woff2": ["font/woff2", [0x77, 0x4f, 0x46, 0x32]],
    ".woff": ["font/woff", [0x77, 0x4f, 0x46, 0x46]],
    ".ttf": ["font/ttf", [0, 1, 0, 0]],
    ".otf": ["font/otf", [0x4f, 0x54, 0x54, 0x4f]],
  };
  const font = fonts[extension];
  if (font) {
    return font[1].every((byte, index) => bytes[index] === byte)
      ? font[0]
      : undefined;
  }
  if (asText(bytes) === undefined) return;
  const types: Record<string, string> = {
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".json": "application/json",
  };
  return types[extension] && types[extension] + "; charset=utf-8";
}

function imageMime(bytes: Uint8Array, real: string): string | undefined {
  const starts = (signature: readonly number[], offset = 0) =>
    signature.every((b, i) => bytes[i + offset] === b);
  const ascii = (signature: string, offset = 0) =>
    starts(Array.from(signature, (c) => c.charCodeAt(0)), offset);
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (starts([255, 216, 255])) return "image/jpeg";
  if (ascii("GIF87a") || ascii("GIF89a")) return "image/gif";
  if (ascii("RIFF") && ascii("WEBP", 8)) return "image/webp";
  if (ascii("BM")) return "image/bmp";
  if (starts([0, 0, 1, 0])) return "image/x-icon";
  if (ascii("ftypavif", 4) || ascii("ftypavis", 4)) return "image/avif";
  if (
    extname(real).toLowerCase() === ".svg" &&
    /<svg[\s/>]/.test(asText(bytes) ?? "")
  ) return "image/svg+xml";
}

function unavailable(): OperationFailure {
  return new OperationFailure("rejected", "file-unavailable", undefined, {
    actionLabel: "Open preview",
    reason: "The file no longer exists or is not available to OTK.",
  });
}

export class LocalFiles {
  constructor(
    private readonly options: {
      home: string;
      deny: readonly string[];
      protectedPaths?: () => readonly string[];
      roots: Pick<ImageRoots, "roots" | "enabled">;
      containerHome?: (sessionID: string) => ContainerHomeMapping | undefined;
    },
  ) {}

  #deny() {
    return [...this.options.deny, ...this.options.protectedPaths?.() ?? []]
      .filter(Boolean).map((path) => resolve(path));
  }

  // Link discovery is not authority to serve a preview.
  private async factScope(
    directory: string,
    extraRoots: readonly string[] = [],
    mapping?: ContainerHomeMapping,
  ): Promise<Scope> {
    const roots = [
      this.options.home,
      directory,
      ...(mapping ? [mapping.privateHome] : []),
      ...extraRoots,
    ].filter(isAbsolute);
    const deny = this.#deny();
    const [realRoots, realDeny] = await Promise.all([
      resolveRoots(roots),
      Promise.all(deny.map(realPath)),
    ]);
    return {
      roots: [...new Set(realRoots)],
      deny: [...deny, ...realDeny.filter(Boolean) as string[]],
    };
  }

  private async resolve(
    input: string,
    directory: string,
    scope: Scope,
    signal?: AbortSignal,
    mapping?: ContainerHomeMapping,
  ): Promise<Target | undefined> {
    const lexical = lexicalPath(input, this.options.home, directory);
    if (!lexical || !permitted(lexical, scope)) return;
    const hostPath = mapContainerPath(lexical, this.options.home, mapping);
    if (!permitted(hostPath, scope)) return;
    const real = await realPath(hostPath);
    if (!real || !contained(real, scope)) return;
    signal?.throwIfAborted();
    const info = await Deno.stat(real);
    if (!info.isFile && !info.isDirectory) return;
    return { lexical, hostPath, real, info };
  }

  /** Pure, zero-I/O grant-folder validation shared by reads and mutations. */
  #validateGrantFolderLexical(
    lexical: string,
    mapping?: ContainerHomeMapping,
  ):
    | {
      ok: true;
      folder: string;
      hostFolder: string;
      lexicalDeny: readonly string[];
    }
    | { ok: false; reason: string } {
    const folder = normalize(dirname(lexical));
    if (!isAbsolute(folder) || folder === "/") {
      return {
        ok: false,
        reason: "The filesystem root cannot be added as an allowed folder.",
      };
    }
    const lexicalDeny = this.#deny();
    const hostFolder = mapContainerPath(folder, this.options.home, mapping);
    if (
      !permitted(folder, { roots: [], deny: lexicalDeny }) ||
      !permitted(hostFolder, { roots: [], deny: lexicalDeny })
    ) {
      return { ok: false, reason: "That folder cannot be allowed." };
    }
    return { ok: true, folder, hostFolder, lexicalDeny };
  }

  /** Canonical grant-folder validation (I/O): used only when probing is authorized. */
  async #validateGrantFolderCanonical(
    hostFolder: string,
    lexicalDeny: readonly string[],
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; realFolder?: string; realDeny: readonly string[] }
    | { ok: false; reason: string }
  > {
    const realFolder = await realPath(hostFolder);
    signal?.throwIfAborted();
    if (realFolder === undefined) {
      return { ok: true, realFolder: undefined, realDeny: lexicalDeny };
    }
    const realDeny = [
      ...lexicalDeny,
      ...(await Promise.all(lexicalDeny.map(realPath))).filter((value) =>
        value !== undefined
      ),
    ];
    signal?.throwIfAborted();
    if (
      realFolder === "/" ||
      !permitted(realFolder, { roots: [], deny: realDeny })
    ) {
      return { ok: false, reason: "That folder cannot be allowed." };
    }
    return { ok: true, realFolder, realDeny };
  }

  /** Single server owner deciding whether granting dirname(lexical) is allowed and effective.
   *  Never probes the filesystem when input.real is undefined (file.images non-probing boundary). */
  async #effectiveGrantFolder(input: {
    directory: string;
    lexical: string;
    hostPath: string;
    real?: string;
    lexicalRoots: readonly string[];
    hostRoots: readonly string[];
    canonicalRoots?: readonly string[];
    mapping?: ContainerHomeMapping;
    hideDotfiles: boolean;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    if (!isAbsolute(input.directory) || !this.options.roots.enabled()) {
      return undefined;
    }
    const { lexical, hostPath, lexicalRoots, hostRoots, mapping } = input;
    // Paths already inside lexical and host roots only failed canonically
    // (outbound symlinks or symlink-to-root escapes); granting dirname cannot help.
    if (
      longestRoot(lexical, lexicalRoots) !== undefined &&
      longestRoot(hostPath, hostRoots) !== undefined
    ) {
      return undefined;
    }
    const lexicalCheck = this.#validateGrantFolderLexical(lexical, mapping);
    if (!lexicalCheck.ok) return undefined;
    const { folder, hostFolder, lexicalDeny } = lexicalCheck;
    const nextLexicalRoots = [...lexicalRoots, folder];
    const nextHostRoots = [...hostRoots, hostFolder];
    const nextLexicalRoot = longestRoot(lexical, nextLexicalRoots);
    const nextHostRoot = longestRoot(hostPath, nextHostRoots);
    if (!nextLexicalRoot || !nextHostRoot) return undefined;
    if (
      (input.hideDotfiles && hidden(lexical, nextLexicalRoot)) ||
      !permitted(lexical, { deny: lexicalDeny, roots: nextLexicalRoots }) ||
      !permitted(hostPath, { deny: lexicalDeny, roots: nextHostRoots })
    ) {
      return undefined;
    }
    // Preserve file.images zero-probe security boundary: never call realPath
    // on unapproved names when input.real was not already resolved in factScope.
    if (input.real === undefined) return folder;

    const canonicalCheck = await this.#validateGrantFolderCanonical(
      hostFolder,
      lexicalDeny,
      input.signal,
    );
    if (!canonicalCheck.ok) return undefined;
    const canonicalRoots = input.canonicalRoots ??
      await resolveRoots(hostRoots);
    input.signal?.throwIfAborted();
    const nextCanonicalRoots = canonicalCheck.realFolder !== undefined
      ? [...canonicalRoots, canonicalCheck.realFolder]
      : canonicalRoots;
    const matched = matchAllowedRoots(
      { lexical, hostPath, real: input.real },
      {
        lexical: nextLexicalRoots,
        hostLexical: nextHostRoots,
        canonical: nextCanonicalRoots,
      },
    );
    if (!matched) return undefined;
    if (
      (input.hideDotfiles && hidden(input.real, matched.canonicalRoot)) ||
      !permitted(input.real, {
        deny: canonicalCheck.realDeny,
        roots: nextCanonicalRoots,
      })
    ) {
      return undefined;
    }
    return folder;
  }

  async stat(
    directory: string,
    paths: readonly string[],
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<FileFact[]> {
    if (paths.length > MAX_STAT_PATHS) {
      throw new HarnessError("params", "Too many local file paths");
    }
    paths.forEach(validateLocalPath);
    signal?.throwIfAborted();
    // Share the root lookup without letting it sit outside the path deadline.
    const mapping = sessionID
      ? this.options.containerHome?.(sessionID)
      : undefined;
    const lexical = this.options.roots.roots(directory, sessionID);
    const hostLexical = mapContainerRoots(lexical, this.options.home, mapping);
    const scope = this.factScope(directory, hostLexical, mapping);
    const previewRoots: PreviewRoots = {
      lexical,
      hostLexical,
      canonical: resolveRoots(hostLexical),
    };
    const facts: FileFact[] = [];
    for (const path of paths) {
      signal?.throwIfAborted();
      facts.push(
        await withinFactDeadline(
          path,
          signal,
          (active) =>
            this.fact(directory, path, scope, previewRoots, active, mapping),
        ),
      );
    }
    return facts;
  }

  private async fact(
    directory: string,
    path: string,
    roots: Promise<Scope>,
    previewRoots: PreviewRoots,
    signal: AbortSignal,
    mapping?: ContainerHomeMapping,
  ): Promise<FileFact> {
    try {
      const scope = await roots;
      signal.throwIfAborted();
      const target = await this.resolve(
        path,
        directory,
        scope,
        signal,
        mapping,
      );
      if (!target) return { path, status: "absent" };
      const { lexical: resolved, real, info } = target;
      if (info.isDirectory) {
        return {
          path,
          status: "directory",
          resolved,
          size: 0,
          preview: "none",
        };
      }
      const canonicalRoots = await previewRoots.canonical;
      signal.throwIfAborted();
      if (
        !matchAllowedRoots(target, {
          lexical: previewRoots.lexical,
          hostLexical: previewRoots.hostLexical,
          canonical: canonicalRoots,
        })
      ) {
        const grantFolder = await this.#effectiveGrantFolder({
          directory,
          lexical: resolved,
          hostPath: target.hostPath,
          real,
          lexicalRoots: previewRoots.lexical,
          hostRoots: previewRoots.hostLexical,
          canonicalRoots,
          mapping,
          hideDotfiles: false,
          signal,
        });
        return {
          path,
          status: "file",
          resolved,
          size: info.size,
          preview: "none",
          outside: true,
          ...(grantFolder ? { grantFolder } : {}),
        };
      }
      if (IMAGE_EXTENSION.test(extname(real))) {
        return {
          path,
          status: "file",
          resolved,
          size: info.size,
          preview: info.size <= MAX_PREVIEW_IMAGE_BYTES ? "image" : "none",
        };
      }
      const sniff = await read(target, scope, SNIFF_BYTES, signal, true);
      if (sniff) {
        return {
          path,
          status: "file",
          resolved,
          size: sniff.size,
          preview:
            asText(sniff.bytes, sniff.bytes.length < sniff.size) === undefined
              ? "none"
              : "text",
        };
      }
    } catch {
      signal.throwIfAborted();
    }
    return { path, status: "absent" };
  }

  /** The shared lexical and canonical boundary for serving local files. */
  async #allowedTarget(
    roots: readonly string[],
    directory: string,
    path: string,
    hideDotfiles: boolean,
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<
    | { target: Target; scope: Scope }
    | {
      status: "outside";
      lexical?: string;
      hostPath?: string;
      hostRoots?: readonly string[];
      canonicalRoots?: readonly string[];
      real?: string;
      mapping?: ContainerHomeMapping;
    }
    | "denied"
    | "missing"
  > {
    const mapping = sessionID
      ? this.options.containerHome?.(sessionID)
      : undefined;
    const lexical = lexicalPath(path, this.options.home, directory);
    if (!lexical) return { status: "outside" };
    const hostPath = mapContainerPath(lexical, this.options.home, mapping);
    const hostRoots = mapContainerRoots(roots, this.options.home, mapping);
    const lexicalRoot = longestRoot(lexical, roots);
    // Don't probe an unapproved name, even to see whether it exists.
    if (!lexicalRoot) {
      return { status: "outside", lexical, hostPath, hostRoots, mapping };
    }
    const lexicalDeny = this.#deny();
    if (
      (hideDotfiles && hidden(lexical, lexicalRoot)) ||
      !permitted(lexical, { deny: lexicalDeny, roots })
    ) return "denied";

    const hostLexicalRoot = longestRoot(hostPath, hostRoots);
    if (!hostLexicalRoot) {
      return { status: "outside", lexical, hostPath, hostRoots, mapping };
    }
    if (!permitted(hostPath, { deny: lexicalDeny, roots: hostRoots })) {
      return "denied";
    }

    signal?.throwIfAborted();
    const real = await realPath(hostPath);
    if (!real) return "missing";
    const canonicalRoots = await resolveRoots(hostRoots);
    const matched = matchAllowedRoots(
      { lexical, hostPath, real },
      { lexical: roots, hostLexical: hostRoots, canonical: canonicalRoots },
    );
    if (!matched) {
      return {
        status: "outside",
        lexical,
        hostPath,
        hostRoots,
        canonicalRoots,
        real,
        mapping,
      };
    }
    const deny = [
      ...lexicalDeny,
      ...(await Promise.all(lexicalDeny.map(realPath))).filter((value) =>
        value !== undefined
      ),
    ];
    const scope = { roots: canonicalRoots, deny };
    if (
      (hideDotfiles && hidden(real, matched.canonicalRoot)) ||
      !permitted(real, scope)
    ) {
      return "denied";
    }
    signal?.throwIfAborted();
    const info = await Deno.stat(real);
    if (!info.isFile && !info.isDirectory) return "missing";
    return { target: { lexical, hostPath, real, info }, scope };
  }

  async resolveGrantFolder(
    directory: string,
    path: string,
    sessionID?: string,
  ): Promise<string> {
    validateLocalPath(path);
    const lexical = lexicalPath(path, this.options.home, directory);
    if (!lexical) {
      throw new HarnessError("params", "Invalid local file path");
    }
    const mapping = sessionID
      ? this.options.containerHome?.(sessionID)
      : undefined;
    const lexicalCheck = this.#validateGrantFolderLexical(lexical, mapping);
    if (!lexicalCheck.ok) {
      throw new OperationFailure("rejected", "folder-not-allowed", undefined, {
        actionLabel: "Allow folder",
        reason: lexicalCheck.reason,
      });
    }
    const canonicalCheck = await this.#validateGrantFolderCanonical(
      lexicalCheck.hostFolder,
      lexicalCheck.lexicalDeny,
    );
    if (!canonicalCheck.ok) {
      throw new OperationFailure("rejected", "folder-not-allowed", undefined, {
        actionLabel: "Allow folder",
        reason: canonicalCheck.reason,
      });
    }
    return lexicalCheck.folder;
  }

  async imageFacts(
    directory: string,
    paths: readonly string[],
    limits: ImageLimits,
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<InlineImageFact[]> {
    if (paths.length > MAX_STAT_PATHS) {
      throw new HarnessError("params", "Too many local file paths");
    }
    paths.forEach(validateLocalPath);
    const roots = this.options.roots.roots(directory, sessionID);
    const output: InlineImageFact[] = [];
    for (const path of paths) {
      signal?.throwIfAborted();
      output.push(
        await withinFactDeadline(
          path,
          signal,
          async (active) =>
            (await this.#imageRead(
              roots,
              directory,
              path,
              limits,
              false,
              active,
              sessionID,
            ))
              .fact,
        ),
      );
    }
    return output;
  }

  async imageBytes(
    directory: string,
    path: string,
    limits: ImageLimits,
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<
    { fact: ImageGood; bytes: Uint8Array<ArrayBuffer>; etag: string } | {
      fact: ImageUnavailable;
    }
  > {
    validateLocalPath(path);
    const result = await this.#imageRead(
      this.options.roots.roots(directory, sessionID),
      directory,
      path,
      limits,
      true,
      signal,
      sessionID,
    );
    if (!("bytes" in result)) return result;
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(result.witness),
    );
    const value = Array.from(
      new Uint8Array(hash, 0, 16),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    return { fact: result.fact, bytes: result.bytes, etag: `"${value}"` };
  }

  async #imageRead(
    roots: readonly string[],
    directory: string,
    path: string,
    limits: ImageLimits,
    complete: boolean,
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<
    { fact: ImageGood; bytes: Uint8Array<ArrayBuffer>; witness: string } | {
      fact: ImageUnavailable;
    }
  > {
    // Existence is disclosed only inside allowed roots.
    const unavailable = (
      reason: InlineImageReason,
      extra?: Pick<
        ImageUnavailable,
        "grantFolder" | "size" | "limit" | "width" | "height"
      >,
    ) => ({ fact: { path, status: "unavailable" as const, reason, ...extra } });
    try {
      const allowed = await this.#allowedTarget(
        roots,
        directory,
        path,
        true,
        signal,
        sessionID,
      );
      if (typeof allowed === "string") return unavailable(allowed);
      if ("status" in allowed) {
        const grantFolder = !complete && allowed.lexical && allowed.hostPath &&
            allowed.hostRoots
          ? await this.#effectiveGrantFolder({
            directory,
            lexical: allowed.lexical,
            hostPath: allowed.hostPath,
            real: allowed.real,
            lexicalRoots: roots,
            hostRoots: allowed.hostRoots,
            canonicalRoots: allowed.canonicalRoots,
            mapping: allowed.mapping,
            hideDotfiles: true,
            signal,
          })
          : undefined;
        return unavailable(
          "outside",
          grantFolder ? { grantFolder } : undefined,
        );
      }
      const { target, scope } = allowed;
      const { lexical: resolved, info } = target;
      if (!info.isFile) return unavailable("missing");
      const tooLarge = (size: number) =>
        unavailable("too-large", { size, limit: limits.maxbytes });
      if (info.size > limits.maxbytes) return tooLarge(info.size);
      const cap = Math.min(limits.maxbytes + 1, info.size + 1);
      const header = Math.min(cap, HEADER_BYTES);
      let opened = await read(target, scope, complete ? cap : header, signal);
      if (!opened) return unavailable("missing");
      if (
        opened.size > limits.maxbytes || opened.bytes.length > limits.maxbytes
      ) return tooLarge(Math.max(opened.bytes.length, opened.size));
      if (opened.size !== info.size) return unavailable("missing");
      if (!rasterType(opened.bytes)) {
        if (
          opened.bytes.length < opened.size && !complete &&
          mightBeSvg(asText(opened.bytes, true) ?? "not svg")
        ) {
          opened = await read(target, scope, cap, signal);
          if (!opened) return unavailable("missing");
          if (
            opened.size > limits.maxbytes ||
            opened.bytes.length > limits.maxbytes
          ) return tooLarge(Math.max(opened.bytes.length, opened.size));
        }
        if (opened.bytes.length !== opened.size) {
          return unavailable("not-image");
        }
      }
      const inspection = inspectImage(opened.bytes, limits);
      if (inspection.reason) return unavailable(inspection.reason, inspection);
      if (complete && opened.bytes.length !== opened.size) {
        return unavailable("missing");
      }
      return {
        fact: {
          path,
          status: "image",
          resolved,
          name: basename(resolved),
          ...inspection,
          size: opened.size,
        },
        bytes: opened.bytes,
        witness: opened.witness,
      };
    } catch {
      signal?.throwIfAborted();
      return unavailable("missing");
    }
  }

  /** Complete, bounded reads for browser tabs, through the preview boundary. */
  async fileBytes(
    directory: string,
    path: string,
    _limits: ImageLimits,
    signal?: AbortSignal,
    raw = false,
    sessionID?: string,
  ): Promise<LocalFileBytes> {
    validateLocalPath(path);
    signal?.throwIfAborted();
    try {
      const allowed = await this.#allowedTarget(
        this.options.roots.roots(directory, sessionID),
        directory,
        path,
        false,
        signal,
        sessionID,
      );
      if (typeof allowed === "string") return { reason: allowed };
      if ("status" in allowed) return { reason: allowed.status };
      const { target, scope } = allowed;
      if (!target.info.isFile) return { reason: "missing" };
      const cap = MAX_LOCAL_FILE_BYTES;
      if (target.info.size > cap) return { reason: "too-large" };
      const opened = await read(
        target,
        scope,
        Math.min(cap + 1, target.info.size + 1),
        signal,
      );
      if (!opened) return { reason: "missing" };
      const { bytes, size } = opened;
      if (size > cap || bytes.length > cap) return { reason: "too-large" };
      if (size !== target.info.size || bytes.length !== size) {
        return { reason: "missing" };
      }
      const extension = extname(target.real).toLowerCase();
      const image = imageMime(bytes, target.real);
      const webMime = webAssetMime(extension, bytes);
      let mime: string;
      if (image) {
        mime = image;
      } else if (
        extname(target.real).toLowerCase() === ".pdf" &&
        bytes.subarray(0, 5).every((byte, i) =>
          byte === "%PDF-".charCodeAt(i)
        ) &&
        bytes.length >= 5
      ) {
        mime = "application/pdf";
      } else if (webMime) {
        mime = webMime;
      } else {
        if (asText(bytes) === undefined) return { reason: "binary" };
        // Unrecognized text remains data, never application-origin code.
        mime = "text/plain; charset=utf-8";
      }
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      const etag = `"${
        Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0"))
          .join("")
      }"`;
      return {
        bytes,
        mime: raw ? "text/plain; charset=utf-8" : mime,
        name: basename(target.lexical),
        resolved: target.real,
        logicalPath: target.lexical,
        etag,
      };
    } catch {
      signal?.throwIfAborted();
      return { reason: "missing" };
    }
  }

  async preview(
    directory: string,
    path: string,
    signal?: AbortSignal,
    sessionID?: string,
  ): Promise<FilePreview> {
    validateLocalPath(path);
    signal?.throwIfAborted();
    try {
      const allowed = await this.#allowedTarget(
        this.options.roots.roots(directory, sessionID),
        directory,
        path,
        false,
        signal,
        sessionID,
      );
      if (typeof allowed !== "string" && "status" in allowed) {
        return { kind: "unavailable", reason: allowed.status };
      }
      if (typeof allowed !== "string") {
        const { target, scope } = allowed;
        const { lexical: resolved, real, info } = target;
        const name = basename(resolved);
        if (info.isDirectory) {
          return { kind: "none", name, resolved, size: 0, reason: "directory" };
        }
        const image = IMAGE_EXTENSION.test(extname(real));
        const cap = image ? MAX_PREVIEW_IMAGE_BYTES : MAX_PREVIEW_TEXT_BYTES;
        if (image && info.size > cap) {
          return {
            kind: "none",
            name,
            resolved,
            size: info.size,
            reason: "too-large",
          };
        }
        const file = await read(target, scope, cap + 1, signal);
        if (file) {
          const { bytes, size } = file;
          const base = { name, resolved, size };
          if (image && (size > cap || bytes.length > cap)) {
            return { ...base, kind: "none", reason: "too-large" };
          }
          const mime = image ? imageMime(bytes, real) : undefined;
          if (mime) {
            return {
              ...base,
              kind: "image",
              mime,
              dataBase64: encodeBase64(bytes),
            };
          }
          const truncated = size > MAX_PREVIEW_TEXT_BYTES ||
            bytes.length > MAX_PREVIEW_TEXT_BYTES;
          const text = asText(
            bytes.subarray(0, MAX_PREVIEW_TEXT_BYTES),
            truncated,
          );
          if (text === undefined) {
            return { ...base, kind: "none", reason: "binary" };
          }
          return {
            ...base,
            kind: "text",
            text,
            truncated,
            lang: fileLanguage(real),
          };
        }
      }
    } catch {
      signal?.throwIfAborted();
    }
    throw unavailable();
  }
}
