// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  isAuthHttpStatus,
  V2NativeError as HarnessError,
} from "./native-failures.ts";
import { type Endpoint, Service } from "@opencode/client/service";
import { isOpencodeV2Version } from "./native-compatibility.ts";

export type VersionProbe =
  | { kind: "opencode-v2-server"; version: string; pid: number }
  | { kind: "opencode-v1"; version: string };
export interface DiscoveredService {
  endpoint: Endpoint;
  version: string;
  pid: number;
}
export interface ProbeTarget {
  url: string;
  source:
    | { kind: "registration"; file: string; pid: number; version?: string }
    | { kind: "config"; fallback?: boolean }
    | { kind: "none"; fallback?: boolean };
  missingRegistration?: string;
  allowUnverifiedVersion?: boolean;
}
export function serviceRegistrationPath(
  env: Record<string, string | undefined>,
): string | undefined {
  const state = env.XDG_STATE_HOME ??
    (env.HOME ? `${env.HOME}/.local/state` : undefined);
  return state ? `${state}/opencode/service.json` : undefined;
}

export function serviceFile(env: Record<string, string | undefined>): string {
  const file = serviceRegistrationPath(env);
  if (!file) {
    throw new HarnessError(
      "config",
      "Cannot locate opencode service registration: HOME is unset",
    );
  }
  return file;
}

/** HTTP 408, 429, and 5xx probe responses indicate temporary unavailability,
 * not a permanent protocol/version mismatch. */
export function isTransientProbeStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}
export function serviceHeaders(endpoint: Endpoint): Record<string, string> {
  return Service.headers(endpoint) ?? {};
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
async function json(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  if (
    !response.headers.get("content-type")?.includes("application/json")
  ) {
    await response.body?.cancel();
    return;
  }
  try {
    return object(await response.json());
  } catch {
    return;
  }
}
export async function probeVersion(
  target: ProbeTarget,
  headers: HeadersInit = {},
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<VersionProbe> {
  const source = target.source;
  // Absolute probe paths target the origin. Keep user-info, query and fragment
  // out of diagnostics without changing the URL used for the request.
  let displayURL = "<invalid URL>";
  try {
    displayURL = new URL(target.url).origin;
  } catch {
    /* the request below reports the invalid target without its bytes */
  }
  const provenance = source.kind === "registration"
    ? `${
      new Headers(headers).has("authorization")
        ? "credentials from"
        : "no credentials were sent;"
    } registration ${source.file}`
    : source.kind === "config"
    ? `harness.url (${displayURL}), credentials from config/env`
    : `no credentials were sent${
      source.fallback ? " (harness.url fallback)" : " (none)"
    }`;
  const failure = (code: string, detail: string) =>
    new HarnessError(
      code,
      `${
        target.missingRegistration
          ? `no opencode service registration at ${target.missingRegistration}; `
          : ""
      }Opencode at ${displayURL}: ${detail}; ${provenance}.`,
    );
  const options = {
    headers,
    signal: AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(5000),
    ]),
  };
  try {
    const response = await fetcher(new URL("/api/info", target.url), options);
    const info = await json(response);
    // Identity evidence is authoritative even on an unsuccessful response. A
    // different registered owner is stale, not a password failure for this owner.
    if (
      source.kind === "registration" && (
        (Number.isSafeInteger(info?.pid) && Number(info?.pid) > 0 &&
          info?.pid !== source.pid) ||
        (source.version !== undefined && typeof info?.version === "string" &&
          info.version !== source.version)
      )
    ) {
      throw failure(
        "discovery",
        "Stale opencode registration: the service PID or version changed",
      );
    }
    if (isAuthHttpStatus(response.status)) {
      throw failure(
        "authentication",
        response.status === 401
          ? "request rejected: authentication failed (401)"
          : "request rejected: authentication forbidden (403)",
      );
    }
    if (isTransientProbeStatus(response.status)) {
      throw failure(
        "no-server",
        `service is temporarily unavailable (/api/info HTTP ${response.status})`,
      );
    }
    if (
      response.ok &&
      info && Number.isSafeInteger(info.pid) &&
      Number(info.pid) > 0
    ) {
      if (
        !target.allowUnverifiedVersion && !isOpencodeV2Version(info.version)
      ) {
        throw failure(
          "version",
          "service returned an incompatible API version",
        );
      }
      return {
        kind: "opencode-v2-server",
        version: typeof info.version === "string" ? info.version : "",
        pid: Number(info.pid),
      };
    }
    const healthResponse = await fetcher(
      new URL("/global/health", target.url),
      options,
    );
    const health = await json(healthResponse);
    if (isAuthHttpStatus(healthResponse.status)) {
      throw failure(
        "authentication",
        healthResponse.status === 401
          ? "request rejected: authentication failed (401)"
          : "request rejected: authentication forbidden (403)",
      );
    }
    if (isTransientProbeStatus(healthResponse.status)) {
      throw failure(
        "no-server",
        `service is temporarily unavailable (/global/health HTTP ${healthResponse.status})`,
      );
    }
    if (
      healthResponse.ok &&
      health?.healthy === true && typeof health.version === "string" &&
      /^1\./.test(health.version)
    ) {
      return { kind: "opencode-v1", version: health.version };
    }
    throw failure(
      "version",
      `server speaks neither the opencode V1 nor V2 JSON API (HTML is not a health response); /api/info HTTP ${response.status}, /global/health HTTP ${healthResponse.status}`,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof HarnessError) throw cause;
    throw failure(
      "no-server",
      "service is unreachable or the probe timed out. Start opencode separately; OTK never starts it",
    );
  }
}
/** Read-only diagnostics precede discover: the SDK intentionally collapses failures. */
export async function discoverV2(
  file: string,
  signal?: AbortSignal,
): Promise<DiscoveredService> {
  let text: string;
  try {
    text = await Deno.readTextFile(file);
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) {
      throw new HarnessError(
        "no-server",
        `No opencode service is running: no opencode service registration at ${file}. Start opencode separately; OTK never starts it.`,
      );
    }
    throw new HarnessError(
      "discovery",
      `Cannot read the opencode service registration ${file}.`,
    );
  }
  let record: Record<string, unknown> | undefined;
  try {
    record = object(parseJson(text));
  } catch { /* classified below */ }
  if (
    !record || typeof record.url !== "string" ||
    !Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 ||
    (record.password !== undefined && typeof record.password !== "string") ||
    (record.version !== undefined && typeof record.version !== "string")
  ) {
    throw new HarnessError(
      "discovery",
      `Malformed opencode service registration ${file}.`,
    );
  }
  try {
    new URL(record.url);
  } catch {
    throw new HarnessError(
      "discovery",
      `Malformed opencode service URL in registration ${file}.`,
    );
  }
  // The user's managed registration owns the endpoint, including its hostname.
  const candidate: Endpoint = {
    url: record.url,
    ...(typeof record.password === "string"
      ? {
        auth: {
          type: "basic",
          username: "opencode",
          password: record.password,
        },
      }
      : {}),
  };
  const found = await probeVersion(
    {
      url: candidate.url,
      allowUnverifiedVersion: true,
      source: {
        kind: "registration",
        file,
        pid: Number(record.pid),
        ...(typeof record.version === "string"
          ? { version: record.version }
          : {}),
      },
    },
    serviceHeaders(candidate),
    signal,
  );
  if (found.kind !== "opencode-v2-server") {
    throw new HarnessError(
      "version",
      `Registered service at ${candidate.url} (registration ${file}) is V1 (${found.version}); use harness.type="opencode-v1".`,
    );
  }
  signal?.throwIfAborted();
  // The SDK requires a string version; the authenticated /api/info PID
  // and a stable registration still bind the endpoint when it omits one.
  const endpoint = found.version ? await Service.discover({ file }) : candidate;
  signal?.throwIfAborted();
  let current: Record<string, unknown> | undefined;
  try {
    current = object(parseJson(await Deno.readTextFile(file)));
  } catch {
    /* a removed or unreadable replacement cannot validate this instance */
  }
  signal?.throwIfAborted();
  if (
    !current ||
    ["id", "version", "url", "pid", "password"].some((key) =>
      current[key] !== record[key]
    ) || !endpoint || endpoint.url !== candidate.url ||
    JSON.stringify(Service.headers(endpoint)) !==
      JSON.stringify(Service.headers(candidate))
  ) {
    throw new HarnessError(
      "discovery-changed",
      `Opencode service registration ${file} at ${candidate.url} changed during discovery; retry the connection.`,
    );
  }
  return { endpoint, version: found.version, pid: found.pid };
}
