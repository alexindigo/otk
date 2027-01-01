// SPDX-License-Identifier: LGPL-3.0-only
import { MAX_PATH_CHARS } from "./local-files.ts";

export const LOCAL_FILE_ROUTE = "local-file";
export const LOCAL_FILE_QUERY_PARAM = "query";
export const MAX_LOCAL_FILE_QUERY_CHARS = MAX_PATH_CHARS;

const CONTROL = /\p{Cc}/u;

/** Normalize a document query string ("?lang=ja" or "lang=ja") for transport in `query=`. */
export function normalizeLocalFileQuery(
  raw: string | undefined,
): string | undefined {
  if (!raw || CONTROL.test(raw)) return undefined;
  const value = raw.startsWith("?") ? raw.slice(1) : raw;
  if (
    !value || value.length > MAX_LOCAL_FILE_QUERY_CHARS || value.includes("#")
  ) return undefined;
  return value;
}

/** Validate a transport `query` param received by `/api/local-file`. */
export function parseLocalFileQueryParam(raw: string): string | undefined {
  if (
    !raw || raw.length > MAX_LOCAL_FILE_QUERY_CHARS || CONTROL.test(raw) ||
    raw.includes("#")
  ) return undefined;
  return raw;
}

/** Normalize a document fragment ("#ja") for local-file URLs. */
export function normalizeLocalFileHash(
  raw: string | undefined,
): string | undefined {
  if (!raw || CONTROL.test(raw)) return undefined;
  return raw.startsWith("#") && raw.length > 1 ? raw : undefined;
}

/** Encode a canonical absolute POSIX path as `/api/local-file/<session>/<segments>` segments. */
export function encodeLocalFilePathSegments(resolved: string): string {
  if (
    !resolved || !resolved.startsWith("/") || resolved === "/" ||
    resolved.endsWith("/") || CONTROL.test(resolved)
  ) {
    throw new Error("Invalid canonical local file path");
  }
  const segments = resolved.slice(1).split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("Invalid canonical local file path segment");
    }
  }
  return segments.map(encodeURIComponent).join("/");
}

/** Decode and validate `/api/local-file/<session>/<segments>` into an absolute POSIX path. */
export function decodeLocalFilePathSegments(
  encoded: string,
): string | undefined {
  if (!encoded || encoded.startsWith("/") || encoded.endsWith("/")) return;
  const segments = encoded.split("/");
  const decoded: string[] = [];
  for (const rawSegment of segments) {
    if (!rawSegment) return;
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return;
    }
    if (
      !segment || segment === "." || segment === ".." ||
      segment.includes("/") || CONTROL.test(segment)
    ) return;
    decoded.push(segment);
  }
  const path = "/" + decoded.join("/");
  return path.length <= MAX_PATH_CHARS ? path : undefined;
}
