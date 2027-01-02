// SPDX-License-Identifier: LGPL-3.0-only
import { extname, join } from "@std/path";
import type { PluginEntry, PluginInstallation } from "./catalog.ts";
import { pluginIDPattern, type PluginSource } from "./manifest.ts";

export function activePlugin(entry: PluginEntry): boolean {
  return entry.enabled && !entry.paused && !entry.error &&
    !entry.approvalExpired &&
    !!entry.manifest && !!entry.digest &&
    (entry.source === "builtin" || entry.approvedDigest === entry.digest);
}
export function pluginAssetPath(path: string): boolean {
  return !!path && !/[\\\0:%?#]/.test(path) &&
    path.split("/").every((part) => !!part && part !== "." && part !== "..");
}
export function pluginAssetMime(path: string): string {
  return ({
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".woff2": "font/woff2",
  } as Record<string, string>)[extname(path).toLowerCase()] ??
    "application/octet-stream";
}
async function regularAsset(root: string, path: string): Promise<boolean> {
  const rootStat = await Deno.lstat(root);
  if (!rootStat.isDirectory || rootStat.isSymlink) return false;
  const parts = path.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = await Deno.lstat(current);
    if (
      stat.isSymlink ||
      (index === parts.length - 1 ? !stat.isFile : !stat.isDirectory)
    ) return false;
  }
  return true;
}
/** Versioned, authenticated assets borrow the catalog's verified installation bytes. */
export class PluginAssetsHttp {
  readonly #installations = new Map<string, Promise<PluginInstallation>>();
  constructor(
    readonly options: {
      entries(): readonly PluginEntry[];
      prepare(entry: PluginEntry): Promise<PluginInstallation>;
    },
  ) {}
  async response(request: Request): Promise<Response> {
    const missing = () =>
      new Response("Not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    if (request.method !== "GET") return missing();
    let segments: string[];
    try {
      const path = new URL(request.url).pathname;
      const match = /\/api\/plugins\/(.+)$/.exec(path);
      if (!match) return missing();
      segments = match[1].split("/").map(decodeURIComponent);
    } catch {
      return missing();
    }
    const [source, id, digest, ...rest] = segments;
    const path = rest.join("/");
    if (
      !["builtin", "user"].includes(source) ||
      !pluginIDPattern.test(id ?? "") ||
      !/^[a-f0-9]{64}$/.test(digest ?? "") || !pluginAssetPath(path) ||
      rest.some((part) => part.includes("/"))
    ) return missing();
    const entries = this.options.entries().filter(activePlugin);
    const keyOf = (entry: PluginEntry) =>
      `${entry.source}:${entry.id}:${entry.digest}`;
    const keys = new Set(entries.map(keyOf));
    for (const key of this.#installations.keys()) {
      if (!keys.has(key)) this.#installations.delete(key);
    }
    const entry = entries.find((entry) =>
      entry.source === source && entry.id === id && entry.digest === digest
    );
    if (
      !entry || path === "manifest.json" ||
      path === entry.manifest?.runtime?.server
    ) return missing();
    const key = keyOf(entry);
    try {
      let prepared = this.#installations.get(key);
      if (!prepared) {
        prepared = this.options.prepare(entry);
        this.#installations.set(key, prepared);
      }
      const installation = await prepared;
      const bytes = installation.assets.get(path);
      if (
        installation.digest !== digest || !bytes ||
        !await regularAsset(installation.readRoot, path) ||
        !this.options.entries().some((current) =>
          current.source === source as PluginSource && current.id === id &&
          current.digest === digest && activePlugin(current)
        )
      ) return missing();
      return new Response(bytes.slice(), {
        headers: {
          "Content-Type": pluginAssetMime(path),
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      this.#installations.delete(key);
      return missing();
    }
  }
}
