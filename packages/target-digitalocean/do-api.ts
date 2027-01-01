// SPDX-License-Identifier: LGPL-3.0-only
import { TargetError, type TargetState } from "@otk/target-contract";
import { type DigitalOceanNetworkType, validateDropletId } from "./config.ts";

export const DEFAULT_DO_API_BASE_URL = "https://api.digitalocean.com/v2";
export const DEFAULT_DO_MAX_RETRIES = 4;
export const DEFAULT_DO_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_DO_RETRY_MAX_DELAY_MS = 10_000;
const MAX_LIST_PAGES = 25;

export type DigitalOceanFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type DigitalOceanSleep = (
  ms: number,
  signal?: AbortSignal,
) => Promise<void>;

export interface DigitalOceanNetworkV4 {
  readonly ip_address: string;
  readonly netmask?: string;
  readonly gateway?: string;
  readonly type: "public" | "private" | string;
}

export interface DigitalOceanDroplet {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly created_at?: string;
  readonly region?: { readonly slug?: string };
  readonly tags?: readonly string[];
  readonly volume_ids?: readonly string[];
  readonly networks?: {
    readonly v4?: readonly DigitalOceanNetworkV4[];
  };
}

export interface DigitalOceanCreateDropletRequest {
  readonly name: string;
  readonly region: string;
  readonly size: string;
  readonly image: number | string;
  readonly ssh_keys: readonly (number | string)[];
  readonly tags: readonly string[];
  readonly user_data: string;
  readonly ipv6?: boolean;
  readonly backups?: boolean;
  readonly monitoring?: boolean;
  readonly volumes?: readonly string[];
}

export interface DigitalOceanVolume {
  readonly id: string;
  readonly name: string;
  readonly region: { readonly slug: string };
  readonly droplet_ids: readonly number[] | null;
  readonly created_at?: string;
  readonly tags?: readonly string[];
}

export interface DigitalOceanCreateVolumeRequest {
  readonly name: string;
  readonly region: string;
  readonly size_gigabytes: number;
  readonly snapshot_id?: string;
  readonly filesystem_type?: "ext4";
  readonly tags: readonly string[];
}

export interface DigitalOceanSnapshot {
  readonly id: string;
  readonly name: string;
  readonly resource_type?: string;
  readonly resource_id?: string;
  readonly regions?: readonly string[];
  readonly min_disk_size?: number;
  readonly size_gigabytes?: number;
  readonly created_at?: string;
  readonly tags?: readonly string[];
}

export interface DigitalOceanAction {
  readonly id: number;
  readonly status: string;
  readonly type: string;
}

export interface DigitalOceanApiClientOptions {
  readonly apiBaseUrl?: string;
  readonly fetchFn?: DigitalOceanFetch;
  readonly sleep?: DigitalOceanSleep;
  readonly clock?: () => number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
}

const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Default abort-aware sleep helper. */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Map DigitalOcean droplet `status` string onto OTK's `TargetState`. */
export function mapDigitalOceanState(status: string | undefined): TargetState {
  switch (status?.trim().toLowerCase()) {
    case "active":
      return "running";
    case "off":
    case "archive":
      return "stopped";
    case "new":
      return "starting";
    default:
      return "unknown";
  }
}

/**
 * Select a valid IPv4 address from a DigitalOcean droplet strictly matching `networkType`
 * (`"public"` vs `"private"` VPC). Never falls back across network types.
 */
export function selectDropletIpv4(
  droplet: DigitalOceanDroplet,
  networkType: DigitalOceanNetworkType,
): string | undefined {
  const list = droplet.networks?.v4;
  if (!Array.isArray(list)) return undefined;
  for (const entry of list) {
    if (!entry || entry.type !== networkType) continue;
    const ip = typeof entry.ip_address === "string"
      ? entry.ip_address.trim()
      : "";
    if (ip && ip !== "0.0.0.0" && IPV4_PATTERN.test(ip)) {
      return ip;
    }
  }
  return undefined;
}

/** Compute bounded retry delay in ms from HTTP response headers (`Retry-After` / `RateLimit-Reset`) or exponential backoff. */
export function parseRetryDelayMs(
  headers: Headers,
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  nowMs: number,
): number {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.round(seconds * 1000));
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return Math.min(maxDelayMs, Math.max(0, parsedDate - nowMs));
    }
  }

  const rateLimitReset = headers.get("ratelimit-reset")?.trim();
  if (rateLimitReset) {
    const epochSeconds = Number(rateLimitReset);
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      const deltaMs = epochSeconds * 1000 - nowMs;
      if (deltaMs >= 0) {
        return Math.min(maxDelayMs, Math.round(deltaMs));
      }
    }
  }

  const exp = baseDelayMs * (2 ** Math.max(0, attempt));
  return Math.min(maxDelayMs, Math.max(0, Math.round(exp)));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504;
}

function scrubSecret(text: string, token: string): string {
  if (!token) return text;
  return text.replaceAll(token, "[redacted]");
}

function safeApiErrorMessage(
  body: unknown,
  fallback: string,
  token: string,
): string {
  if (body && typeof body === "object" && "message" in body) {
    const raw = (body as { message?: unknown }).message;
    if (typeof raw === "string" && raw.trim()) {
      return scrubSecret(raw.trim(), token).slice(0, 240);
    }
  }
  return fallback;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError";
}

async function readJsonSafe(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const data: unknown = await response.json();
    signal?.throwIfAborted();
    return data;
  } catch (error) {
    signal?.throwIfAborted();
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInventoryDroplet(value: unknown): value is DigitalOceanDroplet {
  return isRecord(value) &&
    typeof value.id === "number" && Number.isSafeInteger(value.id) &&
    value.id > 0 && typeof value.name === "string" &&
    typeof value.status === "string" &&
    Array.isArray(value.tags) &&
    value.tags.every((tag: unknown) => typeof tag === "string") &&
    (value.created_at === undefined || typeof value.created_at === "string") &&
    (value.region === undefined ||
      (isRecord(value.region) &&
        (value.region.slug === undefined ||
          typeof value.region.slug === "string")));
}

function parseInventoryPage<T>(
  data: unknown,
  endpoint: URL,
  key: string,
  isEntry: (value: unknown) => value is T,
): {
  readonly entries: readonly T[];
  readonly nextUrl?: string;
} {
  const entries = isRecord(data) ? data[key] : undefined;
  if (
    !isRecord(data) || !Array.isArray(entries) || !entries.every(isEntry)
  ) {
    throw new TargetError(
      "do_api_error",
      `DigitalOcean API returned a malformed ${key} inventory page`,
      { status: 502 },
    );
  }

  const links = data.links;
  const pages = isRecord(links) ? links.pages : undefined;
  const next = isRecord(pages) ? pages.next : undefined;
  const url = typeof next === "string" && next.trim()
    ? URL.parse(next, endpoint)
    : null;
  if (
    (links !== undefined && !isRecord(links)) ||
    (pages !== undefined && !isRecord(pages)) ||
    (next !== undefined &&
      (!url || url.origin !== endpoint.origin ||
        url.pathname !== endpoint.pathname || url.username || url.password ||
        url.hash))
  ) {
    throw new TargetError(
      "do_api_error",
      `DigitalOcean API returned an invalid ${key} inventory pagination link`,
      { status: 502 },
    );
  }
  return { entries, nextUrl: url?.href };
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) &&
    value.every((entry: unknown) => typeof entry === "string");
}

function isVolume(value: unknown): value is DigitalOceanVolume {
  return isRecord(value) && typeof value.id === "string" && !!value.id &&
    typeof value.name === "string" && isRecord(value.region) &&
    typeof value.region.slug === "string" &&
    (value.droplet_ids === null || (Array.isArray(value.droplet_ids) &&
      value.droplet_ids.every((id: unknown) => Number.isSafeInteger(id)))) &&
    (value.tags == null || isStringArray(value.tags));
}

function isSnapshot(value: unknown): value is DigitalOceanSnapshot {
  return isRecord(value) && typeof value.id === "string" && !!value.id &&
    typeof value.name === "string" &&
    (value.regions == null || isStringArray(value.regions)) &&
    (value.tags == null || isStringArray(value.tags)) &&
    (value.min_disk_size === undefined ||
      (typeof value.min_disk_size === "number" &&
        Number.isSafeInteger(value.min_disk_size) && value.min_disk_size >= 0));
}

function isAction(value: unknown): value is DigitalOceanAction {
  return isRecord(value) && Number.isSafeInteger(value.id) &&
    typeof value.status === "string" && typeof value.type === "string";
}

function parseResource<T>(
  payload: unknown,
  key: string,
  isResource: (value: unknown) => value is T,
): T {
  const value = isRecord(payload) ? payload[key] : undefined;
  if (!isResource(value)) {
    throw new TargetError(
      "do_api_error",
      `DigitalOcean API returned a malformed ${key} response`,
      { status: 502 },
    );
  }
  return value;
}

/** DigitalOcean v2 REST client with bounded retries for idempotent requests and redacted errors. */
export class DigitalOceanApiClient {
  readonly #baseUrl: string;
  readonly #fetchFn: DigitalOceanFetch;
  readonly #sleep: DigitalOceanSleep;
  readonly #clock: () => number;
  readonly #maxRetries: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;

  constructor(options: DigitalOceanApiClientOptions = {}) {
    this.#baseUrl = (options.apiBaseUrl ?? DEFAULT_DO_API_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#clock = options.clock ?? Date.now;
    this.#maxRetries = Math.max(
      0,
      options.maxRetries ?? DEFAULT_DO_MAX_RETRIES,
    );
    this.#retryBaseDelayMs = Math.max(
      0,
      options.retryBaseDelayMs ?? DEFAULT_DO_RETRY_BASE_DELAY_MS,
    );
    this.#retryMaxDelayMs = Math.max(
      this.#retryBaseDelayMs,
      options.retryMaxDelayMs ?? DEFAULT_DO_RETRY_MAX_DELAY_MS,
    );
  }

  async #request(
    method: "GET" | "POST" | "DELETE",
    pathOrUrl: string,
    token: string,
    options: {
      readonly body?: unknown;
      readonly allowNotFound?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{ readonly status: number; readonly data: unknown }> {
    const url = pathOrUrl.startsWith("http://") ||
        pathOrUrl.startsWith("https://")
      ? pathOrUrl
      : `${this.#baseUrl}${
        pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`
      }`;

    // Neither create nor lifecycle POST has a verified idempotency mechanism.
    const maxRetries = method === "POST" ? 0 : this.#maxRetries;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (options.signal?.aborted) {
        throw new DOMException(
          "DigitalOcean API request aborted",
          "AbortError",
        );
      }

      let response: Response;
      try {
        response = await this.#fetchFn(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(options.body !== undefined
              ? { "Content-Type": "application/json" }
              : {}),
          },
          ...(options.body !== undefined
            ? { body: JSON.stringify(options.body) }
            : {}),
          signal: options.signal,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw new DOMException(
            "DigitalOcean API request aborted",
            "AbortError",
          );
        }
        if (isAbortError(error)) throw error;
        if (attempt < maxRetries) {
          const delay = Math.min(
            this.#retryMaxDelayMs,
            this.#retryBaseDelayMs * (2 ** attempt),
          );
          await this.#sleep(delay, options.signal);
          continue;
        }
        throw new TargetError(
          "do_network_error",
          "Failed to reach DigitalOcean API",
          { status: 502 },
        );
      }

      if (response.status === 404 && options.allowNotFound) {
        await response.body?.cancel().catch(() => {});
        options.signal?.throwIfAborted();
        return { status: 404, data: undefined };
      }

      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        const delay = parseRetryDelayMs(
          response.headers,
          attempt,
          this.#retryBaseDelayMs,
          this.#retryMaxDelayMs,
          this.#clock(),
        );
        await response.body?.cancel().catch(() => {});
        await this.#sleep(delay, options.signal);
        continue;
      }

      const data = await readJsonSafe(response, options.signal);

      if (response.ok) {
        return { status: response.status, data };
      }

      if (response.status === 401 || response.status === 403) {
        throw new TargetError(
          "do_auth_failed",
          "DigitalOcean API authentication failed",
          { status: 502 },
        );
      }
      if (response.status === 404) {
        throw new TargetError(
          "do_not_found",
          "DigitalOcean resource not found",
          { status: 404 },
        );
      }
      if (response.status === 429) {
        throw new TargetError(
          "do_rate_limited",
          "DigitalOcean API rate limit exceeded",
          { status: 429 },
        );
      }
      if (response.status === 422 || response.status === 400) {
        throw new TargetError(
          "do_invalid_request",
          safeApiErrorMessage(
            data,
            `DigitalOcean API rejected request (HTTP ${response.status})`,
            token,
          ),
          { status: 400 },
        );
      }

      throw new TargetError(
        "do_api_error",
        safeApiErrorMessage(
          data,
          `DigitalOcean API request failed (HTTP ${response.status})`,
          token,
        ),
        { status: 502 },
      );
    }

    throw new TargetError(
      "do_api_error",
      "DigitalOcean API retries exhausted",
      { status: 502 },
    );
  }

  /** Fetch a single droplet by exact numeric ID (`GET /v2/droplets/<id>`). */
  async getDroplet(
    token: string,
    dropletId: number,
    signal?: AbortSignal,
  ): Promise<
    | { readonly notFound: true }
    | { readonly notFound: false; readonly droplet: DigitalOceanDroplet }
  > {
    const id = validateDropletId(dropletId);
    const res = await this.#request("GET", `/droplets/${id}`, token, {
      allowNotFound: true,
      signal,
    });
    if (res.status === 404) {
      return { notFound: true };
    }
    const droplet = (res.data as { droplet?: DigitalOceanDroplet } | undefined)
      ?.droplet;
    if (!droplet || typeof droplet.id !== "number") {
      throw new TargetError(
        "do_api_error",
        "DigitalOcean API returned malformed droplet response",
        { status: 502 },
      );
    }
    return { notFound: false, droplet };
  }

  /** Create a new droplet (`POST /v2/droplets`). */
  async createDroplet(
    token: string,
    request: DigitalOceanCreateDropletRequest,
    signal?: AbortSignal,
  ): Promise<DigitalOceanDroplet> {
    const res = await this.#request("POST", "/droplets", token, {
      body: request,
      signal,
    });
    const droplet = (res.data as { droplet?: DigitalOceanDroplet } | undefined)
      ?.droplet;
    if (!droplet || typeof droplet.id !== "number") {
      throw new TargetError(
        "do_api_error",
        "DigitalOcean API returned malformed create-droplet response",
        { status: 502 },
      );
    }
    return droplet;
  }

  /**
   * Delete a single droplet strictly by exact numeric ID (`DELETE /v2/droplets/<id>`).
   * NEVER issues tag-based bulk `DELETE /v2/droplets?tag_name=...`.
   */
  async deleteDroplet(
    token: string,
    dropletId: number,
    signal?: AbortSignal,
  ): Promise<{ readonly alreadyGone: boolean }> {
    const id = validateDropletId(dropletId);
    const res = await this.#request("DELETE", `/droplets/${id}`, token, {
      allowNotFound: true,
      signal,
    });
    return { alreadyGone: res.status === 404 };
  }

  /** List droplets matching a tag (`GET /v2/droplets?tag_name=<tag>&per_page=200`) across pages. */
  listDropletsByTag(
    token: string,
    tagName: string,
    signal?: AbortSignal,
  ): Promise<readonly DigitalOceanDroplet[]> {
    const endpoint = new URL(`${this.#baseUrl}/droplets`);
    endpoint.searchParams.set("tag_name", tagName);
    return this.#list(token, endpoint, "droplets", isInventoryDroplet, signal);
  }

  #endpoint(path: string): URL {
    return new URL(`${this.#baseUrl}${path}`);
  }

  async #list<T>(
    token: string,
    endpoint: URL,
    key: string,
    isEntry: (value: unknown) => value is T,
    signal?: AbortSignal,
  ): Promise<readonly T[]> {
    const entries: T[] = [];
    endpoint.searchParams.set("per_page", "200");
    let nextUrl: string | undefined = endpoint.href;

    for (let page = 0; page < MAX_LIST_PAGES && nextUrl; page++) {
      const res = await this.#request("GET", nextUrl, token, { signal });
      const result = parseInventoryPage(res.data, endpoint, key, isEntry);
      entries.push(...result.entries);
      nextUrl = result.nextUrl;
    }
    if (nextUrl) {
      throw new TargetError(
        "do_api_error",
        `DigitalOcean ${key} inventory exceeds ${MAX_LIST_PAGES} pages`,
        { status: 502 },
      );
    }

    return entries;
  }

  async getSnapshot(
    token: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<DigitalOceanSnapshot | undefined> {
    const result = await this.#request(
      "GET",
      `/snapshots/${encodeURIComponent(id)}`,
      token,
      { allowNotFound: true, signal },
    );
    if (result.status === 404) return undefined;
    const snapshot = parseResource(result.data, "snapshot", isSnapshot);
    if (snapshot.id !== id) {
      throw new TargetError(
        "do_api_error",
        "DigitalOcean snapshot ID mismatch",
        {
          status: 502,
        },
      );
    }
    return snapshot;
  }

  listVolumeSnapshots(
    token: string,
    signal?: AbortSignal,
  ): Promise<readonly DigitalOceanSnapshot[]> {
    const endpoint = this.#endpoint("/snapshots");
    endpoint.searchParams.set("resource_type", "volume");
    return this.#list(token, endpoint, "snapshots", isSnapshot, signal);
  }

  async createVolume(
    token: string,
    body: DigitalOceanCreateVolumeRequest,
    signal?: AbortSignal,
  ): Promise<DigitalOceanVolume> {
    const result = await this.#request("POST", "/volumes", token, {
      body,
      signal,
    });
    return parseResource(result.data, "volume", isVolume);
  }

  async getVolume(
    token: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<DigitalOceanVolume | undefined> {
    const result = await this.#request(
      "GET",
      `/volumes/${encodeURIComponent(id)}`,
      token,
      { allowNotFound: true, signal },
    );
    if (result.status === 404) return undefined;
    const volume = parseResource(result.data, "volume", isVolume);
    if (volume.id !== id) {
      throw new TargetError("do_api_error", "DigitalOcean volume ID mismatch", {
        status: 502,
      });
    }
    return volume;
  }

  async deleteVolume(token: string, id: string, signal?: AbortSignal) {
    await this.#request("DELETE", `/volumes/${encodeURIComponent(id)}`, token, {
      allowNotFound: true,
      signal,
    });
  }

  async volumeAction(
    token: string,
    id: string,
    body: {
      readonly type: "attach" | "detach";
      readonly droplet_id: number;
      readonly region: string;
    },
    signal?: AbortSignal,
  ): Promise<DigitalOceanAction> {
    const result = await this.#request(
      "POST",
      `/volumes/${encodeURIComponent(id)}/actions`,
      token,
      { body, signal },
    );
    return parseResource(result.data, "action", isAction);
  }

  async waitForVolumeAction(
    token: string,
    volumeID: string,
    action: DigitalOceanAction,
    pollMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const path = `/volumes/${
      encodeURIComponent(volumeID)
    }/actions/${action.id}`;
    while (action.status === "in-progress") {
      await this.#sleep(pollMs, signal);
      const result = await this.#request("GET", path, token, { signal });
      action = parseResource(result.data, "action", isAction);
    }
    if (action.status !== "completed") {
      throw new TargetError(
        "do_volume_action_failed",
        `DigitalOcean volume ${action.type} action ${action.id} failed`,
        { status: 502 },
      );
    }
  }

  async createVolumeSnapshot(
    token: string,
    id: string,
    body: { readonly name: string; readonly tags: readonly string[] },
    signal?: AbortSignal,
  ): Promise<DigitalOceanSnapshot> {
    const result = await this.#request(
      "POST",
      `/volumes/${encodeURIComponent(id)}/snapshots`,
      token,
      { body, signal },
    );
    return parseResource(result.data, "snapshot", isSnapshot);
  }

  async deleteSnapshot(token: string, id: string, signal?: AbortSignal) {
    await this.#request(
      "DELETE",
      `/snapshots/${encodeURIComponent(id)}`,
      token,
      {
        allowNotFound: true,
        signal,
      },
    );
  }

  async listVolumesByTag(
    token: string,
    tag: string,
    signal?: AbortSignal,
  ): Promise<DigitalOceanVolume[]> {
    // The volumes endpoint documents name/region filters, not a tag filter.
    const volumes = await this.#list(
      token,
      this.#endpoint("/volumes"),
      "volumes",
      isVolume,
      signal,
    );
    return volumes.filter((volume) => volume.tags?.includes(tag));
  }

  /** Trigger a lifecycle action (`power_on` or `shutdown`) on a droplet by exact ID. */
  async runDropletAction(
    token: string,
    dropletId: number,
    type: "power_on" | "shutdown",
    signal?: AbortSignal,
  ): Promise<DigitalOceanAction | undefined> {
    const id = validateDropletId(dropletId);
    const res = await this.#request("POST", `/droplets/${id}/actions`, token, {
      body: { type },
      signal,
    });
    return (res.data as { action?: DigitalOceanAction } | undefined)?.action;
  }
}
