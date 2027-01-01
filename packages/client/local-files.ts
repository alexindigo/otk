// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FileFactFound,
  isSessionID,
  LOCAL_FILE_QUERY_PARAM,
  LOCAL_FILE_ROUTE,
  normalizeLocalFileHash,
  normalizeLocalFileQuery,
} from "@otk/protocol";

/** Use the owning connection's API base, including its sidecar path prefix. */
export function localFileUrl(target: {
  api: URL;
  sessionID: string;
  path: string;
  search?: string;
  hash?: string;
}): string {
  const url = new URL(LOCAL_FILE_ROUTE, target.api);
  url.searchParams.set("session", target.sessionID);
  url.searchParams.set("path", target.path);
  const query = normalizeLocalFileQuery(target.search);
  if (query !== undefined) {
    url.searchParams.set(LOCAL_FILE_QUERY_PARAM, query);
  }
  const hash = normalizeLocalFileHash(target.hash);
  if (hash !== undefined) url.hash = hash;
  return url.href;
}

/** Tab serving also supports PDFs, which have no in-app preview renderer. */
export function canOpenLocalFileInNewTab(target?: {
  sessionID: string;
  fact?: FileFactFound;
}): boolean {
  return !!target && isSessionID(target.sessionID) &&
    target.fact?.status === "file";
}
