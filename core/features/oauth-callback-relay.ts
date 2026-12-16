// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface LoopbackRedirectTarget {
  protocol: "http:" | "https:";
  host: string;
  port: number;
  pathname: string;
}

export interface ValidatedLoopbackCallback {
  port: number;
  pathname: string;
  search: string;
  target: LoopbackRedirectTarget;
}

function unbracketHost(hostname: string): string {
  return hostname.replace(/^\[([^\]]+)\]$/, "$1").toLowerCase();
}

function resolvedPort(url: URL): number {
  const port = url.port
    ? Number(url.port)
    : url.protocol === "https:"
    ? 443
    : 80;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
}

function rejectCallback(reason: string): OperationFailure {
  return new OperationFailure("rejected", "providers.callback", undefined, {
    reason,
  });
}

/** Extract the strict loopback redirect_uri target from an OAuth authorization URL. */
export function loopbackRedirectTarget(
  authUrl: string,
): LoopbackRedirectTarget | undefined {
  let redirect: URL;
  try {
    const uri = new URL(authUrl).searchParams.get("redirect_uri");
    if (!uri) return undefined;
    redirect = new URL(uri);
  } catch {
    return undefined;
  }
  if (redirect.protocol !== "http:" && redirect.protocol !== "https:") {
    return undefined;
  }
  if (redirect.username || redirect.password) return undefined;
  const host = unbracketHost(redirect.hostname);
  if (!LOOPBACK_HOSTS.has(host)) return undefined;
  const port = resolvedPort(redirect);
  if (!port) return undefined;
  return {
    protocol: redirect.protocol,
    host,
    port,
    pathname: redirect.pathname,
  };
}

/** Strictly verify that a pasted callback URL matches the attempt's loopback redirect_uri. */
export function validateLoopbackCallbackUrl(
  authUrl: string,
  pastedUrl: string,
): ValidatedLoopbackCallback {
  const expected = loopbackRedirectTarget(authUrl);
  if (!expected) {
    throw rejectCallback(
      "This sign-in attempt does not use a loopback callback URL.",
    );
  }
  const trimmed = pastedUrl.trim();
  if (!trimmed) {
    throw rejectCallback(
      "Paste the full callback URL from your browser's address bar.",
    );
  }
  let pasted: URL;
  try {
    pasted = new URL(trimmed);
  } catch {
    throw rejectCallback(
      "Paste the full callback URL from your browser's address bar.",
    );
  }
  if (
    (pasted.protocol !== "http:" && pasted.protocol !== "https:") ||
    pasted.protocol !== expected.protocol
  ) {
    throw rejectCallback(
      "The pasted callback URL protocol does not match this sign-in attempt.",
    );
  }
  if (pasted.username || pasted.password) {
    throw rejectCallback(
      "The pasted callback URL must not include credentials.",
    );
  }
  const pastedHost = unbracketHost(pasted.hostname);
  if (!LOOPBACK_HOSTS.has(pastedHost)) {
    throw rejectCallback(
      "The pasted callback URL must target localhost or a loopback address.",
    );
  }
  const port = resolvedPort(pasted);
  if (port !== expected.port) {
    throw rejectCallback(
      `The pasted callback URL port does not match expected port ${expected.port}.`,
    );
  }
  if (pasted.pathname !== expected.pathname) {
    throw rejectCallback(
      "The pasted callback URL path does not match this sign-in attempt.",
    );
  }
  return {
    port: expected.port,
    pathname: pasted.pathname,
    search: pasted.search,
    target: expected,
  };
}

/** Deliver a validated remote-browser callback URL directly to this host's loopback listener. */
export async function deliverLoopbackCallback(
  authUrl: string,
  pastedUrl: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<void> {
  const validated = validateLoopbackCallbackUrl(authUrl, pastedUrl);
  const suffix = `:${validated.port}${validated.pathname}${validated.search}`;
  const candidates = [
    `${validated.target.protocol}//127.0.0.1${suffix}`,
    `${validated.target.protocol}//[::1]${suffix}`,
  ];
  let response: Response | undefined;
  let lastError: unknown;
  for (const url of candidates) {
    if (signal?.aborted) throw signal.reason;
    try {
      response = await fetchFn(url, {
        method: "GET",
        redirect: "manual",
        signal,
      });
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  if (!response) {
    throw new OperationFailure("unavailable", "providers.callback", lastError, {
      reason:
        `Could not reach the local sign-in callback listener on port ${validated.port}.`,
    });
  }
  try {
    if (response.status >= 400) {
      throw rejectCallback(
        `The sign-in callback was rejected (HTTP ${response.status}).`,
      );
    }
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}
