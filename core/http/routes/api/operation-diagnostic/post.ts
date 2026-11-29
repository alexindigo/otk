// SPDX-License-Identifier: LGPL-3.0-only
import type { Handler } from "@pathfinder/pathfinder";
import "../../../app.ts";

/** Same-origin authenticated browser diagnostics; no request inputs or bodies. */
const handler: Handler = (request, { app }) => {
  if (request._raw.headers.get("origin") !== new URL(request._raw.url).origin) {
    return new Response(null, { status: 403 });
  }
  const headers = request._raw.headers;
  const id = headers.get("x-otk-diagnostic-id") ?? "";
  const operation = headers.get("x-otk-operation") ?? "";
  const detail = headers.get("x-otk-diagnostic-cause") ?? "";
  if (
    !/^[\w./:@-]{1,128}$/.test(operation) ||
    !/^[a-f0-9-]{36}$/.test(id) || !detail || detail.length > 2400 ||
    Number(headers.get("content-length")) !== 0 ||
    headers.has("transfer-encoding")
  ) return new Response(null, { status: 400 });
  let cause: string;
  try {
    cause = decodeURIComponent(detail);
  } catch {
    return new Response(null, { status: 400 });
  }
  app.operationDiagnostic?.(`browser:${operation}`, id, cause);
  return new Response(null, { status: 204 });
};
export default handler;
