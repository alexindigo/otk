// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, type ReadAdmission } from "@otk/harness";
import {
  decodeLocalFilePathSegments,
  encodeLocalFilePathSegments,
  LOCAL_FILE_QUERY_PARAM,
  LOCAL_FILE_ROUTE,
  parseLocalFileQueryParam,
} from "@otk/protocol";
import { sessionID } from "../ws/params.ts";
import {
  type ImageLimits,
  type LocalFiles,
  validateLocalPath,
} from "./local-files.ts";

const ERROR_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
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
  // A comma inside an opaque tag is data, not a list delimiter.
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

/** Auth is supplied by the normal API middleware before session or file lookup. */
export class LocalFileHttp {
  constructor(
    private readonly options: {
      files: Pick<LocalFiles, "fileBytes">;
      limits: ImageLimits;
      reads: ReadAdmission;
      directory(sessionID: string, signal: AbortSignal): Promise<string>;
    },
  ) {}

  async pathResponse(
    request: Request,
    signal = request.signal,
  ): Promise<Response> {
    if (request.method !== "GET") return rejection(405, "method");
    const url = new URL(request.url);
    const match = /\/api\/local-file\/([^/]+)\/(.+)$/.exec(url.pathname);
    let id: string, path: string;
    try {
      if (!match) return rejection(400, "params");
      id = sessionID({ session: decodeURIComponent(match[1]) }, "session")!;
      const decoded = decodeLocalFilePathSegments(match[2]);
      if (!decoded) return rejection(400, "params");
      path = decoded;
      validateLocalPath(path);
    } catch {
      return rejection(400, "params");
    }
    return await this.serve(request, id, path, signal, "path");
  }

  async response(
    request: Request,
    signal = request.signal,
  ): Promise<Response> {
    if (request.method !== "GET") return rejection(405, "method");
    const query = new URL(request.url).searchParams;
    let id: string, path: string, documentQuery: string | undefined;
    const rawMode = query.has("raw") || query.has("download");
    try {
      if (
        query.getAll("session").length !== 1 ||
        query.getAll("path").length !== 1 ||
        [...query.keys()].some((key) =>
          !["session", "path", "raw", "download", LOCAL_FILE_QUERY_PARAM]
            .includes(key)
        ) ||
        ["raw", "download"].some((key) =>
          query.has(key) &&
          (query.getAll(key).length !== 1 || query.get(key) !== "1")
        )
      ) return rejection(400, "params");
      if (query.has(LOCAL_FILE_QUERY_PARAM)) {
        if (rawMode || query.getAll(LOCAL_FILE_QUERY_PARAM).length !== 1) {
          return rejection(400, "params");
        }
        documentQuery = parseLocalFileQueryParam(
          query.get(LOCAL_FILE_QUERY_PARAM)!,
        );
        if (documentQuery === undefined) return rejection(400, "params");
      }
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
      rawMode ? "raw" : "file",
      documentQuery,
    );
  }

  private async serve(
    request: Request,
    id: string,
    path: string,
    signal: AbortSignal,
    mode: "file" | "raw" | "path",
    documentQuery?: string,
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
        mode === "raw",
        id,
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
        const location = new URL(
          `${LOCAL_FILE_ROUTE}/${encodeURIComponent(id)}/${
            encodeLocalFilePathSegments(file.resolved)
          }`,
          request.url,
        );
        if (documentQuery) location.search = `?${documentQuery}`;
        return new Response(null, {
          status: 302,
          headers: { ...ERROR_HEADERS, Location: location.href },
        });
      }
      const filename = encodeURIComponent(file.name).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      );
      const headers = {
        ...ERROR_HEADERS,
        "Content-Type": file.mime,
        "Content-Disposition": "inline; filename*=UTF-8''" + filename,
        "Cache-Control": "private, no-cache",
        ETag: file.etag,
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
