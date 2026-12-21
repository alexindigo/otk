// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, relative, resolve } from "@std/path";
import type { Files } from "@otk/contract";
import type { Client } from "./client.ts";
import type { NativeReadiness } from "./readiness.ts";

export interface NativeFile {
  name: string;
  path: string;
  absolute: string;
  type: "file" | "directory";
  ignored: boolean;
}

export interface NativeCatalogListing {
  physical: string;
  items: { path: string; canonicalPath: string; directory: boolean }[];
}

/** Supported stock listings omit symlinks and mark native project-root ignores. */
export async function readCatalogFiles(
  client: Client,
  directory: string,
  path: string,
  signal: AbortSignal,
  metadata: NativeReadiness,
  files?: Pick<Files, "ignored">,
): Promise<NativeCatalogListing> {
  const physical = await metadata.run(
    signal,
    () => Deno.realPath(resolve(directory, path)),
    "interactive",
  );
  signal.throwIfAborted();
  const items = await client.json<NativeFile[]>("/file", {
    lane: "interactive",
    query: { directory, path },
    signal,
  });
  const candidates = items.filter((item) =>
    !item.ignored && item.name !== ".git"
  ).map(
    (item) => {
      if (
        !item.path || !isAbsolute(item.absolute) ||
        !["file", "directory"].includes(item.type)
      ) {
        throw new Error("Malformed native file listing");
      }
      const path = relative(directory, item.absolute);
      if (path === ".." || path.startsWith("../") || isAbsolute(path)) {
        throw new Error("Native file listing escaped its directory");
      }
      return {
        path,
        canonicalPath: item.absolute,
        directory: item.type === "directory",
      };
    },
  );
  // V1's ignored flag knows the project-root .gitignore and .ignore only.
  // Apply Git's nested and repository-local rules before admitting children.
  if (!files?.ignored) return { physical, items: candidates };
  const key = (item: typeof candidates[number]) =>
    item.path + (item.directory ? "/" : "");
  const { ignored } = await metadata.run(
    signal,
    () =>
      files.ignored!({ path: directory, entries: candidates.map(key) }, {
        signal,
      }),
    "interactive",
  );
  const excluded = new Set(ignored);
  return {
    physical,
    items: candidates.filter((item) => !excluded.has(key(item))),
  };
}
