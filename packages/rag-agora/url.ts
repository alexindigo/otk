// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson, tryParseJson } from "@otk/json";
import { RagError, type RagErrorCode } from "@otk/rag-contract";

const RESPONSE_BYTES = 4 * 1024 * 1024;

export function validateRagBaseUrl(raw: string): URL {
  const error = new RagError(
    "invalid",
    "Knowledge search requires an HTTP(S) URL without credentials, query or fragment.",
  );
  const value = raw.trim();
  if (!/^https?:\/\/[^/\\]+/i.test(value) || /[?#\\\p{Cc}]/u.test(value)) {
    throw error;
  }
  const authority = value.slice(value.indexOf("//") + 2).split("/", 1)[0];
  if (authority.includes("@")) throw error;
  const url = URL.parse(value);
  if (
    !url || !["http:", "https:"].includes(url.protocol) || url.username ||
    url.password
  ) {
    throw error;
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

export function endpoint(base: URL, path: string): URL {
  const url = new URL(base);
  url.pathname = base.pathname.replace(/\/$/, "") + path;
  return url;
}

function httpError(status: number): RagErrorCode {
  switch (status) {
    case 400:
    case 422:
      return "invalid";
    case 404:
      return "not-found";
    case 429:
      return "busy";
    default:
      return "unavailable";
  }
}

function detail(raw: string): string | undefined {
  const value = tryParseJson(raw);
  if (value === undefined) return raw.trim().slice(0, 1000) || undefined;
  if (!value || typeof value !== "object" || !("detail" in value)) return;
  if (typeof value.detail === "string") return value.detail.slice(0, 1000);
  if (Array.isArray(value.detail)) {
    return value.detail.flatMap((row: unknown) =>
      row && typeof row === "object" && "msg" in row &&
        typeof row.msg === "string"
        ? [row.msg]
        : []
    ).join("; ").slice(0, 1000) || undefined;
  }
}

export function invalidResponse(
  message = "Invalid knowledge search response.",
): never {
  throw new RagError("invalid-response", message);
}

async function bodyText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > RESPONSE_BYTES) {
        await reader.cancel();
        invalidResponse("Knowledge search response exceeded 4 MiB.");
      }
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function fetchJson(
  fetcher: typeof fetch,
  url: URL,
  options: { timeout: number; signal?: AbortSignal; body?: object },
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options.timeout);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  try {
    signal.throwIfAborted();
    const response = await fetcher(url, {
      signal,
      redirect: "error",
      ...(options.body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options.body),
      }),
    });
    const raw = await bodyText(response);
    if (!response.ok) {
      throw new RagError(
        httpError(response.status),
        detail(raw) || `HTTP ${response.status}`,
      );
    }
    try {
      return parseJson(raw);
    } catch {
      invalidResponse();
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (timeout.aborted) {
      throw new RagError("timeout", "Knowledge search timed out.");
    }
    if (error instanceof RagError) throw error;
    throw new RagError(
      "unavailable",
      "Knowledge search could not reach the index.",
    );
  }
}
