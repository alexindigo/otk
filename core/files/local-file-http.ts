// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, type ReadAdmission } from "@otk/harness";
import { allowedOrigin } from "../auth/middleware.ts";
import type { ServiceConfig } from "../config/schema.ts";
import { sessionID } from "../ws/params.ts";
import { normalize } from "@std/path/posix";
import {
  collectCssViewPaths,
  collectHtmlViewPaths,
} from "./html-view-paths.ts";
import {
  type ImageLimits,
  type LocalFiles,
  validateLocalPath,
} from "./local-files.ts";

type HtmlView = {
  sessionID: string;
  expires: number;
  allowedPaths: ReadonlySet<string>;
};

export function htmlViewPolicy(viewURL: string): string {
  const url = new URL(viewURL);
  const prefix = url.origin +
    url.pathname.slice(0, url.pathname.indexOf("/api/local-file-view/")) +
    "/api/local-file-view/" +
    /\/api\/local-file-view\/([^/]+)\//.exec(url.pathname)![1] + "/";
  return `sandbox allow-scripts; default-src 'none'; connect-src 'none'; form-action 'none'; style-src 'unsafe-inline' ${prefix}; img-src data: blob: ${prefix}; font-src data: ${prefix}; script-src 'unsafe-inline' ${prefix}`;
}

const ERROR_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};
function rejection(status: number, code: string): Response {
  return status === 404
    ? new Response("Not found", { status, headers: ERROR_HEADERS })
    : Response.json({ code }, { status, headers: ERROR_HEADERS });
}

/** RFC 9110 If-None-Match uses weak comparison, including for strong validators. */
export function matchesIfNoneMatch(
  header: string | null,
  etag: string,
): boolean {
  if (header === null) return false;
  const value = header.trim();
  if (value === "*") return true;
  const current = /^(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")$/.exec(etag)?.[1];
  if (current === undefined) return false;
  // A comma inside an opaque tag is data, not a list delimiter. Empty list
  // elements are tolerated, but malformed validators cannot yield a match.
  const validator =
    /[ \t]*(?:(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*"))?[ \t]*(?:,|$)/y;
  let offset = 0, matched = false;
  while (offset < value.length) {
    validator.lastIndex = offset;
    const parsed = validator.exec(value);
    if (!parsed || validator.lastIndex === offset) return false;
    matched ||= parsed[1] === current;
    offset = validator.lastIndex;
  }
  return matched;
}

/** Auth is supplied by the API middleware, before session or file lookup. */
export class LocalFileHttp {
  #views = new Map<string, HtmlView>();
  static readonly viewTTL = 30 * 60 * 1000;
  static readonly maxViews = 256;

  constructor(
    private readonly options: {
      files: Pick<LocalFiles, "fileBytes">;
      limits: ImageLimits;
      reads: ReadAdmission;
      directory(sessionID: string, signal: AbortSignal): Promise<string>;
      now?: () => number;
    },
  ) {}

  private mintViewToken(
    sessionID: string,
    allowedPaths: ReadonlySet<string>,
  ): string {
    const now = (this.options.now ?? Date.now)();
    for (const [token, view] of this.#views) {
      if (view.expires <= now) this.#views.delete(token);
    }
    while (this.#views.size >= LocalFileHttp.maxViews) {
      this.#views.delete(this.#views.keys().next().value!);
    }
    const token = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    this.#views.set(token, {
      sessionID,
      expires: now + LocalFileHttp.viewTTL,
      allowedPaths,
    });
    return token;
  }

  private resolveViewToken(token: string): HtmlView | undefined {
    const view = this.#views.get(token);
    if (!view) return;
    if (view.expires <= (this.options.now ?? Date.now)()) {
      this.#views.delete(token);
      return;
    }
    return view;
  }

  /** Only this GET endpoint accepts the scoped read-only bearer capability. */
  async viewResponse(
    request: Request,
    signal = request.signal,
  ): Promise<Response> {
    if (request.method !== "GET") return rejection(405, "method");
    const match = /\/api\/local-file-view\/([^/]+)\/(.+)$/.exec(
      new URL(request.url).pathname,
    );
    if (!match) return rejection(404, "view");
    const view = this.resolveViewToken(match[1]);
    if (!view) return rejection(404, "view");
    let path: string;
    try {
      path = "/" + decodeURIComponent(match[2]);
      validateLocalPath(path);
      path = normalize(path);
    } catch {
      return rejection(400, "params");
    }
    if (!view.allowedPaths.has(path)) return rejection(403, "file-outside");
    return await this.serve(request, view.sessionID, path, signal, "view");
  }

  /** Freeze the dependency graph at minting; serving a file cannot expand it. */
  private async htmlViewPaths(
    htmlText: string,
    resolvedHtmlPath: string,
    directory: string,
    signal: AbortSignal,
  ): Promise<ReadonlySet<string>> {
    const paths = new Set(collectHtmlViewPaths(htmlText, resolvedHtmlPath));
    // Set iteration visits newly discovered imports once, including cyclic CSS.
    for (const path of paths) {
      if (!/\.css$/i.test(path)) continue;
      const file = await this.options.files.fileBytes(
        directory,
        path,
        this.options.limits,
        signal,
        true,
      );
      if ("reason" in file || file.mime !== "text/css; charset=utf-8") continue;
      for (
        const dependency of collectCssViewPaths(
          new TextDecoder().decode(file.bytes),
          path,
        )
      ) paths.add(dependency);
    }
    return paths;
  }

  async response(
    request: Request,
    cfg: Pick<ServiceConfig, "server">,
    signal = request.signal,
  ): Promise<Response> {
    if (request.method !== "GET") return rejection(405, "method");
    if (
      (request.headers.has("origin") ||
        request.headers.get("sec-fetch-site") === "cross-site") &&
      !allowedOrigin(request, cfg)
    ) return rejection(403, "origin");
    const query = new URL(request.url).searchParams;
    let id: string, path: string;
    try {
      if (
        query.getAll("session").length !== 1 ||
        query.getAll("path").length !== 1 ||
        [...query.keys()].some((key) =>
          !["session", "path", "raw", "download"].includes(key)
        ) ||
        ["raw", "download"].some((key) =>
          query.has(key) &&
          (query.getAll(key).length !== 1 || query.get(key) !== "1")
        )
      ) return rejection(400, "params");
      id = sessionID({ session: query.get("session") }, "session")!;
      path = query.get("path")!;
      validateLocalPath(path);
    } catch {
      return rejection(400, "params");
    }
    return await this.serve(
      request,
      id,
      path,
      signal,
      query.has("raw") || query.has("download") ? "raw" : "file",
    );
  }

  private async serve(
    request: Request,
    id: string,
    path: string,
    signal: AbortSignal,
    mode: "file" | "raw" | "view",
  ): Promise<Response> {
    let directory: string;
    try {
      directory = await this.options.directory(id, signal);
    } catch (error) {
      signal.throwIfAborted();
      return error instanceof HarnessError && error.code === "session"
        ? rejection(404, "session")
        : rejection(503, "file-unavailable");
    }
    const release = await this.options.reads.acquire(
      signal,
      true,
      undefined,
      "interactive",
    );
    try {
      const file = await this.options.files.fileBytes(
        directory,
        path,
        this.options.limits,
        signal,
        mode === "view",
      );
      if ("reason" in file) {
        const status = {
          outside: 403,
          denied: 403,
          missing: 404,
          "too-large": 413,
          binary: 415,
        };
        return rejection(status[file.reason], "file-" + file.reason);
      }
      if (mode === "file" && /\.(?:html?)$/i.test(file.name)) {
        const paths = await this.htmlViewPaths(
          new TextDecoder().decode(file.bytes),
          file.resolved,
          directory,
          signal,
        );
        const token = this.mintViewToken(id, paths);
        const view = new URL(
          "local-file-view/" + token + "/" +
            file.resolved.split("/").slice(1).map(encodeURIComponent).join("/"),
          request.url,
        );
        return new Response(null, {
          status: 302,
          headers: {
            ...ERROR_HEADERS,
            Location: view.href,
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      const filename = encodeURIComponent(file.name).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      );
      const headers = {
        ...ERROR_HEADERS,
        "Content-Type": file.mime,
        // CSP sandbox blocks the built-in PDF viewer. PDFs are still isolated
        // from active app content; SVG and all textual content remain sandboxed.
        "Content-Security-Policy": file.mime === "application/pdf"
          ? "default-src 'none'"
          : "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Content-Disposition": "inline; filename*=UTF-8''" + filename,
        "Cache-Control": "private, no-cache",
        ETag: file.etag,
        ...(mode === "view"
          ? {
            "Content-Security-Policy": file.mime === "application/pdf"
              ? "default-src 'none'"
              : htmlViewPolicy(request.url),
            "Cross-Origin-Resource-Policy": "cross-origin",
            "Referrer-Policy": "no-referrer",
          }
          : {}),
      };
      if (matchesIfNoneMatch(request.headers.get("if-none-match"), file.etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(file.bytes, {
        headers: {
          ...headers,
          "Content-Length": String(file.bytes.byteLength),
        },
      });
    } finally {
      release();
    }
  }
}
