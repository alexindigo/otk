// SPDX-License-Identifier: LGPL-3.0-only
import { extname, join, normalize } from "@std/path";
import { clientRequestPolicy, type ServiceConfig } from "../config/schema.ts";
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
};
const ASSET_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".svg",
  ".js",
  ".mjs",
  ".css",
  ".map",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".json",
  ".wasm",
  ".txt",
]);
const NAVIGATION_DESTINATIONS = new Set([
  "document",
  "iframe",
  "frame",
  "empty",
]);
const COMPRESSIBLE_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".json",
  ".wasm",
  ".txt",
]);
const MIN_GZIP_BYTES = 1024;
const MAX_GZIP_CACHE_ENTRIES = 64;
const HASHED_ASSET_PATTERN = /^assets\/.+-[A-Za-z0-9_-]{6,}\.[A-Za-z0-9]+$/;
const gzipCache = new Map<
  string,
  { size: number; gzipped: Uint8Array<ArrayBuffer> }
>();

/** Content-hashed Vite bundles under assets/ can be cached immutably by browsers. */
export function isImmutableAssetPath(safe: string): boolean {
  return HASHED_ASSET_PATTERN.test(safe);
}

/** True when the client advertises gzip support without q=0 rejection. */
export function acceptsGzip(
  acceptEncoding: string | null | undefined,
): boolean {
  if (!acceptEncoding) return false;
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    if (rawName.trim() !== "gzip") continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (!qParam) return true;
    const q = Number.parseFloat(qParam.slice(2));
    return Number.isFinite(q) && q > 0;
  }
  return false;
}

/** Decide whether a static asset should be served gzip-compressed. */
export function shouldGzipAsset(
  ext: string,
  byteLength: number,
  acceptEncoding: string | null | undefined,
): boolean {
  return byteLength >= MIN_GZIP_BYTES &&
    COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase()) &&
    acceptsGzip(acceptEncoding);
}

async function gzipBytes(
  bytes: Uint8Array<ArrayBuffer>,
  cacheKey?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (cacheKey) {
    const cached = gzipCache.get(cacheKey);
    if (cached && cached.size === bytes.byteLength) return cached.gzipped;
  }
  const stream = new Blob([bytes]).stream().pipeThrough(
    new CompressionStream("gzip"),
  );
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  if (cacheKey) {
    if (gzipCache.size >= MAX_GZIP_CACHE_ENTRIES) {
      const oldest = gzipCache.keys().next().value;
      if (oldest !== undefined) gzipCache.delete(oldest);
    }
    gzipCache.set(cacheKey, { size: bytes.byteLength, gzipped: compressed });
  }
  return compressed;
}

function notFound() {
  return new Response("Not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
export async function staticFile(
  path: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    // The compiled VFS and host filesystem use different directory-read errors.
    // Only regular files are readable assets, including the SPA index.
    if (!(await Deno.stat(path)).isFile) return null;
    return await Deno.readFile(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return null;
  }
}
/** Optional application bootstrap facts, not live preference state. */
export interface PageSeed {
  legacyTextSize?: string;
}

export async function staticResponse(
  path: string,
  app: {
    staticRoot: string;
    cfg?: Pick<ServiceConfig, "requests" | "connection">;
    build?: string;
    pageSeed?: PageSeed;
  },
  request?: { dest?: string | null; acceptEncoding?: string | null },
): Promise<Response> {
  if (path === "/api" || path.startsWith("/api/")) {
    return Response.json({ code: "not_found" }, { status: 404 });
  }
  const root = app.staticRoot;
  let relative: string;
  try {
    relative = decodeURIComponent(path.slice(1)) || "index.html";
  } catch {
    return notFound();
  }
  const safe = normalize(relative);
  if (safe.startsWith("../") || safe === ".." || safe.startsWith("/")) {
    return notFound();
  }
  const html = (bytes: Uint8Array): Response => {
    // Relative assets are rooted at the sidecar's mount, not at a fallback
    // route's depth. Relative ascent also retains a stripped proxy prefix.
    const depth = safe.split("/").filter(Boolean).length -
      (safe.endsWith("/") ? 0 : 1);
    const base = depth > 0 ? "../".repeat(depth) : "./";
    const facts = {
      ...(app.cfg ? { policy: clientRequestPolicy(app.cfg) } : {}),
      ...(app.build ? { build: app.build } : {}),
      ...app.pageSeed,
    };
    const bootstrap = Object.keys(facts).length
      ? `<script type="application/json" id="otk-bootstrap">${
        JSON.stringify(facts).replaceAll("<", "\\u003c")
      }</script>`
      : "";
    const text = new TextDecoder().decode(bytes).replace(
      "<head>",
      `<head><base href="${base}">${bootstrap}`,
    );
    return new Response(text, {
      headers: {
        "content-type": types[".html"],
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
      },
    });
  };
  const fullPath = join(root, safe);
  const bytes = await staticFile(fullPath);
  if (bytes !== null) {
    const ext = extname(safe);
    if (ext === ".html") return html(bytes);
    const headers: Record<string, string> = {
      "content-type": types[ext] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    };
    if (isImmutableAssetPath(safe)) {
      headers["Cache-Control"] = "public, max-age=31536000, immutable";
    }
    if (shouldGzipAsset(ext, bytes.byteLength, request?.acceptEncoding)) {
      const compressed = await gzipBytes(
        bytes,
        isImmutableAssetPath(safe) ? fullPath : undefined,
      );
      headers["Content-Encoding"] = "gzip";
      headers["Vary"] = "Accept-Encoding";
      return new Response(compressed, { headers });
    }
    return new Response(bytes, { headers });
  }
  if (
    (request?.dest && !NAVIGATION_DESTINATIONS.has(request.dest)) ||
    ASSET_EXTENSIONS.has(extname(safe).toLowerCase())
  ) return notFound();
  const index = await staticFile(join(root, "index.html"));
  if (index !== null) return html(index);
  const fallback = await Deno.readFile(
    new URL("../static/index.html", import.meta.url),
  );
  return app.build
    ? html(fallback)
    : new Response(fallback, { headers: { "content-type": types[".html"] } });
}
