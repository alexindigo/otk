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
  request?: { dest?: string | null },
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
  const bytes = await staticFile(join(root, safe));
  if (bytes !== null) {
    if (extname(safe) === ".html") return html(bytes);
    return new Response(bytes, {
      headers: {
        "content-type": types[extname(safe)] || "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
      },
    });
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
