// SPDX-License-Identifier: LGPL-3.0-only
import { boundedInteger } from "./bounds.ts";

export type FileKind = "file" | "directory" | "symlink" | "other";

/** Files under one private root; paths outside it and link traversal are rejected. */
export interface LocalFiles {
  stat(path: string, signal?: AbortSignal): Promise<{
    readonly exists: boolean;
    readonly kind?: FileKind;
    readonly size?: number;
    readonly mtimeMs?: number;
  }>;
  read(
    path: string,
    options?: { readonly offset?: number; readonly maxBytes?: number },
    signal?: AbortSignal,
  ): Promise<{
    readonly bytes: Uint8Array;
    readonly truncated: boolean;
    readonly size: number;
    readonly mtimeMs: number;
  }>;
  list(
    dir: string,
    options?: { readonly cursor?: string; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<{
    readonly entries: readonly {
      readonly name: string;
      readonly kind: FileKind;
    }[];
    readonly nextCursor?: string;
  }>;
  mkdir(
    path: string,
    options?: { readonly recursive?: boolean },
    signal?: AbortSignal,
  ): Promise<void>;
  write(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
}

function fileKind(
  entry: { isFile: boolean; isDirectory: boolean; isSymlink: boolean },
): FileKind {
  if (entry.isFile) return "file";
  if (entry.isDirectory) return "directory";
  return entry.isSymlink ? "symlink" : "other";
}

export function localFiles(root: string): LocalFiles {
  function filePath(path: string): string {
    const candidate = path.startsWith("/") ? path : `${root}/${path}`;
    const segments = candidate.split("/");
    if (
      (candidate !== root && !candidate.startsWith(`${root}/`)) ||
      segments.includes("..")
    ) throw new TypeError("File path is outside the private root");
    return "/" +
      segments.filter((segment) => segment && segment !== ".").join("/");
  }

  async function checked(
    path: string,
    leaf: "reject-link" | "inspect-link",
    signal?: AbortSignal,
  ) {
    const fullPath = filePath(path);
    const segments = fullPath.slice(root.length).split("/").filter(Boolean);
    let cursor = root;
    for (const [index, segment] of segments.entries()) {
      signal?.throwIfAborted();
      cursor += `/${segment}`;
      try {
        if (
          (await Deno.lstat(cursor)).isSymlink &&
          (leaf === "reject-link" || index !== segments.length - 1)
        ) {
          throw new TypeError(
            "Symbolic link traversal is outside the private root",
          );
        }
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) break;
        throw error;
      }
    }
    signal?.throwIfAborted();
    return fullPath;
  }

  return {
    async stat(path, signal) {
      const fullPath = await checked(path, "inspect-link", signal);
      try {
        const info = await Deno.lstat(fullPath);
        return {
          exists: true,
          kind: fileKind(info),
          size: info.size,
          mtimeMs: info.mtime?.getTime(),
        };
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return { exists: false };
        throw error;
      }
    },
    async read(path, { offset = 0, maxBytes = 1024 * 1024 } = {}, signal) {
      boundedInteger(offset, "offset");
      boundedInteger(maxBytes, "maxBytes");
      const fullPath = await checked(path, "reject-link", signal);
      const info = await Deno.lstat(fullPath);
      if (!info.isFile) throw new TypeError("Expected a regular file");
      using file = await Deno.open(fullPath, { read: true });
      await file.seek(offset, Deno.SeekMode.Start);
      const bytes = new Uint8Array(
        Math.min(maxBytes, Math.max(0, info.size - offset)),
      );
      let count = 0;
      while (count < bytes.length) {
        signal?.throwIfAborted();
        const size = await file.read(bytes.subarray(count));
        if (size === null) break;
        count += size;
      }
      signal?.throwIfAborted();
      return {
        bytes: bytes.subarray(0, count),
        truncated: offset + count < info.size,
        size: info.size,
        mtimeMs: info.mtime?.getTime() ?? 0,
      };
    },
    async list(path, { cursor = "", limit = 1000 } = {}, signal) {
      boundedInteger(limit, "limit", 1);
      const entries = [];
      for await (
        const entry of Deno.readDir(await checked(path, "reject-link", signal))
      ) {
        signal?.throwIfAborted();
        if (entry.name > cursor) {
          entries.push({ name: entry.name, kind: fileKind(entry) });
        }
      }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      return {
        entries: entries.slice(0, limit),
        nextCursor: entries.length > limit
          ? entries[limit - 1].name
          : undefined,
      };
    },
    async mkdir(path, options, signal) {
      await Deno.mkdir(await checked(path, "reject-link", signal), options);
    },
    async write(path, bytes, signal) {
      await Deno.writeFile(await checked(path, "reject-link", signal), bytes, {
        signal,
        mode: 0o600,
      });
    },
  };
}
