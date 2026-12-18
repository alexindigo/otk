// SPDX-License-Identifier: LGPL-3.0-only
import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import * as tls from "node:tls";
import { TargetError, type TargetSnapshot } from "@otk/target-contract";
import {
  normalizeTlsFingerprint,
  type ProxmoxApiManagementConfig,
  validateSnapshotName,
} from "./config.ts";
import {
  isProxmoxCtidCollisionError,
  isProxmoxNotFoundError,
  isProxmoxNotRunningError,
  isUsableGuestIpv4,
  mapProxmoxState,
  type ProxmoxCloneOutcome,
  type ProxmoxCloneRequest,
  type ProxmoxConfigResult,
  type ProxmoxConfigUpdate,
  type ProxmoxContainerConfig,
  type ProxmoxContainerSummary,
  type ProxmoxManager,
  type ProxmoxStatusResult,
} from "./manager.ts";
import type { ProxmoxSecretResolver } from "./secret.ts";

const MAX_API_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TASK_POLL_INTERVAL_MS = 250;
const DEFAULT_TASK_TIMEOUT_MS = 120_000;

export interface PveHttpRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly tlsFingerprint?: string;
  readonly signal?: AbortSignal;
}

export interface PveHttpResponse {
  readonly status: number;
  readonly statusText?: string;
  readonly body: string;
}

export type PveHttpClient = (req: PveHttpRequest) => Promise<PveHttpResponse>;

export interface PveApiManagerOptions {
  readonly httpClient?: PveHttpClient;
  readonly taskPollIntervalMs?: number;
  readonly taskTimeoutMs?: number;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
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

function isIpLiteral(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare) || bare.includes(":");
}

/** Decode an HTTP/1.1 `Transfer-Encoding: chunked` body buffer. */
export function decodeChunkedBody(raw: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 0;
  const dec = new TextDecoder();

  while (offset < raw.byteLength) {
    let lineEnd = -1;
    for (let i = offset; i + 1 < raw.byteLength; i++) {
      if (raw[i] === 0x0d && raw[i + 1] === 0x0a) {
        lineEnd = i;
        break;
      }
    }
    if (lineEnd === -1) break;
    const sizeLine = dec.decode(raw.subarray(offset, lineEnd)).split(";")[0]
      .trim();
    const size = Number.parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size < 0) {
      throw new TargetError(
        "proxmox_api_protocol_error",
        "Malformed chunked HTTP response from Proxmox VE API",
        { status: 502 },
      );
    }
    offset = lineEnd + 2;
    if (size === 0) break;
    if (offset + size > raw.byteLength) {
      throw new TargetError(
        "proxmox_api_protocol_error",
        "Truncated chunked HTTP response from Proxmox VE API",
        { status: 502 },
      );
    }
    chunks.push(raw.subarray(offset, offset + size));
    total += size;
    offset += size + 2; // Skip trailing CRLF after chunk payload.
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** Parse a raw HTTP/1.1 response received over a pinned TLS socket. */
export function parseRawHttpResponse(raw: Uint8Array): PveHttpResponse {
  let headerEnd = -1;
  for (let i = 0; i + 3 < raw.byteLength; i++) {
    if (
      raw[i] === 0x0d &&
      raw[i + 1] === 0x0a &&
      raw[i + 2] === 0x0d &&
      raw[i + 3] === 0x0a
    ) {
      headerEnd = i;
      break;
    }
  }
  if (headerEnd === -1) {
    throw new TargetError(
      "proxmox_api_protocol_error",
      "Malformed HTTP response from Proxmox VE API",
      { status: 502 },
    );
  }
  const dec = new TextDecoder();
  const head = dec.decode(raw.subarray(0, headerEnd));
  const lines = head.split("\r\n");
  const statusMatch = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0] ?? "");
  if (!statusMatch) {
    throw new TargetError(
      "proxmox_api_protocol_error",
      "Invalid HTTP status line from Proxmox VE API",
      { status: 502 },
    );
  }
  const status = Number(statusMatch[1]);
  let isChunked = false;
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(":");
    if (colon <= 0) continue;
    const name = lines[i].slice(0, colon).trim().toLowerCase();
    const val = lines[i].slice(colon + 1).trim().toLowerCase();
    if (name === "transfer-encoding" && val.includes("chunked")) {
      isChunked = true;
    }
  }
  const bodySlice = raw.subarray(headerEnd + 4);
  const decodedBytes = isChunked ? decodeChunkedBody(bodySlice) : bodySlice;
  return { status, statusText: statusMatch[2], body: dec.decode(decodedBytes) };
}

/**
 * Perform an HTTPS request verifying the leaf peer certificate's SHA-256
 * fingerprint in constant time BEFORE writing any HTTP request bytes
 * (so `Authorization: PVEAPIToken=...` is never transmitted to an unverified peer).
 */
export function pinnedTlsHttpRequest(
  req: PveHttpRequest,
): Promise<PveHttpResponse> {
  if (req.signal?.aborted) {
    return Promise.reject(new DOMException("Request aborted", "AbortError"));
  }
  if (!req.tlsFingerprint) {
    return Promise.reject(
      new TargetError(
        "invalid_config",
        "Pinned TLS request requires tlsFingerprint",
        { status: 400 },
      ),
    );
  }

  const expectedHex = normalizeTlsFingerprint(req.tlsFingerprint);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const parsedUrl = new URL(req.url);
  if (parsedUrl.protocol !== "https:") {
    return Promise.reject(
      new TargetError("invalid_config", "Proxmox API URL must use https://", {
        status: 400,
      }),
    );
  }

  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
  const pathWithQuery = `${parsedUrl.pathname}${parsedUrl.search}` || "/";
  const bodyBytes = req.body !== undefined
    ? new TextEncoder().encode(req.body)
    : undefined;

  return new Promise<PveHttpResponse>((resolve, reject) => {
    let settled = false;
    let verified = false;
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    // Intentionally disable CA chain validation ONLY to enforce exact leaf
    // certificate SHA-256 pinning on `secureConnect` before writing any bytes.
    const socket = tls.connect({
      host: hostname,
      port,
      ...(isIpLiteral(hostname) ? {} : { servername: hostname }),
      rejectUnauthorized: false,
    });

    const finish = (error: unknown, value?: PveHttpResponse) => {
      if (settled) return;
      settled = true;
      req.signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      if (error !== undefined) {
        socket.destroy();
        reject(error);
      } else {
        resolve(value!);
      }
    };

    const onAbort = () => {
      finish(new DOMException("Request aborted", "AbortError"));
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("error", (err) => {
      finish(
        new TargetError(
          "proxmox_api_transport_error",
          "Proxmox VE HTTPS connection failed",
          { status: 502, cause: err },
        ),
      );
    });

    socket.once("secureConnect", () => {
      if (settled) return;
      const peer = socket.getPeerCertificate(false);
      if (!peer || !peer.raw || peer.raw.byteLength === 0) {
        finish(
          new TargetError(
            "tls_fingerprint_mismatch",
            "Proxmox VE peer did not present a verifiable TLS certificate",
            { status: 502 },
          ),
        );
        return;
      }

      const actualBuf = createHash("sha256").update(peer.raw).digest();
      if (
        actualBuf.byteLength !== expectedBuf.byteLength ||
        !timingSafeEqual(actualBuf, expectedBuf)
      ) {
        finish(
          new TargetError(
            "tls_fingerprint_mismatch",
            "Proxmox VE TLS certificate SHA-256 fingerprint does not match pinned tlsFingerprint",
            { status: 502 },
          ),
        );
        return;
      }

      verified = true;
      const headerLines: string[] = [
        `${req.method} ${pathWithQuery} HTTP/1.1`,
        `Host: ${parsedUrl.host}`,
        "Connection: close",
      ];
      for (const [k, v] of Object.entries(req.headers)) {
        if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) {
          finish(
            new TargetError(
              "invalid_config",
              "Invalid HTTP header for Proxmox VE API request",
              { status: 400 },
            ),
          );
          return;
        }
        headerLines.push(`${k}: ${v}`);
      }
      if (bodyBytes !== undefined) {
        headerLines.push(`Content-Length: ${bodyBytes.byteLength}`);
      }
      headerLines.push("", "");
      socket.write(headerLines.join("\r\n"));
      if (bodyBytes && bodyBytes.byteLength > 0) {
        socket.write(bodyBytes);
      }
    });

    socket.on("data", (chunk: Uint8Array) => {
      if (!verified || settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_API_RESPONSE_BYTES) {
        finish(
          new TargetError(
            "proxmox_api_response_too_large",
            "Proxmox VE API response exceeded size limit",
            { status: 502 },
          ),
        );
        return;
      }
      chunks.push(new Uint8Array(chunk));
    });

    socket.on("end", () => {
      if (!verified) {
        finish(
          new TargetError(
            "tls_fingerprint_mismatch",
            "TLS connection closed before certificate fingerprint verification completed",
            { status: 502 },
          ),
        );
        return;
      }
      const combined = new Uint8Array(totalBytes);
      let off = 0;
      for (const chunk of chunks) {
        combined.set(chunk, off);
        off += chunk.byteLength;
      }
      try {
        finish(undefined, parseRawHttpResponse(combined));
      } catch (error) {
        finish(error);
      }
    });

    socket.on("close", () => {
      if (!settled) {
        finish(
          new TargetError(
            "proxmox_api_transport_error",
            "Proxmox VE HTTPS connection closed unexpectedly",
            { status: 502 },
          ),
        );
      }
    });
  });
}

/**
 * Default Proxmox VE HTTPS client:
 * - Uses standard `fetch` with full system CA TLS verification when `tlsFingerprint` is omitted;
 * - Uses `pinnedTlsHttpRequest` (constant-time leaf SHA-256 verification before sending headers)
 *   when `tlsFingerprint` is configured. Never blindly disables TLS verification.
 */
export async function defaultPveHttpClient(
  req: PveHttpRequest,
): Promise<PveHttpResponse> {
  if (req.tlsFingerprint) {
    return await pinnedTlsHttpRequest(req);
  }
  const response = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: req.signal,
  });
  const body = await response.text();
  return { status: response.status, statusText: response.statusText, body };
}

function formatPveAuthHeader(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.startsWith("PVEAPIToken=")
    ? trimmed
    : `PVEAPIToken=${trimmed}`;
}

function extractApiErrorDetail(
  { body, status, statusText }: PveHttpResponse,
): string {
  try {
    const parsed = JSON.parse(body) as {
      message?: string;
      errors?: Record<string, string>;
    };
    const parts: string[] = [];
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      parts.push(parsed.message.trim());
    }
    if (parsed.errors && typeof parsed.errors === "object") {
      for (const [k, v] of Object.entries(parsed.errors)) {
        parts.push(`${k}: ${v}`);
      }
    }
    if (parts.length > 0) return parts.join("; ");
  } catch {
    // Non-JSON response body.
  }
  if (statusText?.trim()) return statusText.trim();
  const trimmed = body.trim();
  return trimmed ? trimmed.slice(0, 512) : `HTTP ${status}`;
}

function requireWorkerId(response: PveHttpResponse): string {
  const upid = parseJsonData<unknown>(response.body, response.status);
  // Match Proxmox's PVE::UPID format, including the 9-digit pstart variant.
  const format =
    /^UPID:[A-Za-z0-9-]+:[A-Fa-f0-9]{8}:[A-Fa-f0-9]{8,9}:[A-Fa-f0-9]{8}:[^:\s/]+:[^:\s/]*:[^:\s/]+:$/;
  if (typeof upid !== "string" || !format.test(upid)) {
    throw new TargetError(
      "proxmox_api_protocol_error",
      "Proxmox VE did not return a valid task ID",
      { status: 502 },
    );
  }
  return upid;
}

function cloneWaitError(
  error: unknown,
  node: string,
  ctid: number,
  upid: string,
): Error {
  const cause = new Error(
    `Clone task ${upid} for ${node}/${ctid} could not be confirmed`,
    { cause: error },
  );
  if (error instanceof TargetError) {
    return new TargetError(error.code, error.safeMessage, {
      status: error.status,
      cause,
    });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return Object.assign(new DOMException(error.message, error.name), {
      cause,
    });
  }
  return new TargetError(
    "proxmox_clone_wait_failed",
    "Could not confirm Proxmox VE clone task completion",
    { status: 502, cause },
  );
}

function parseJsonData<T>(body: string, status: number): T {
  try {
    const parsed = JSON.parse(body) as { data?: T };
    return parsed.data as T;
  } catch (error) {
    throw new TargetError(
      "proxmox_api_protocol_error",
      `Invalid JSON response from Proxmox VE API (HTTP ${status})`,
      { status: 502, cause: error },
    );
  }
}

/** Extract the first usable IPv4 address from Proxmox `/lxc/{vmid}/interfaces` response data. */
export function parsePveInterfacesIpv4(data: unknown): string | undefined {
  if (!Array.isArray(data)) return undefined;
  for (const iface of data) {
    if (!iface || typeof iface !== "object") continue;
    const rec = iface as Record<string, unknown>;
    if (rec.name === "lo") continue;
    if (typeof rec.inet === "string") {
      const ip = rec.inet.split("/")[0]?.trim();
      if (ip && isUsableGuestIpv4(ip)) return ip;
    }
    if (Array.isArray(rec["ip-addresses"])) {
      for (const entry of rec["ip-addresses"]) {
        if (!entry || typeof entry !== "object") continue;
        const addr = entry as Record<string, unknown>;
        if (
          addr["ip-address-type"] === "ipv4" &&
          typeof addr["ip-address"] === "string" &&
          isUsableGuestIpv4(addr["ip-address"])
        ) {
          return addr["ip-address"];
        }
      }
    }
  }
  return undefined;
}

/** Create a `ProxmoxManager` backed by the Proxmox VE HTTPS API (`PVEAPIToken` via host secret ref). */
export function createApiProxmoxManager(
  node: string,
  mgmt: ProxmoxApiManagementConfig,
  resolveSecret: ProxmoxSecretResolver,
  options: PveApiManagerOptions = {},
): ProxmoxManager {
  const httpClient = options.httpClient ?? defaultPveHttpClient;
  const pollIntervalMs = options.taskPollIntervalMs ??
    DEFAULT_TASK_POLL_INTERVAL_MS;
  const taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const nodeSegment = encodeURIComponent(node);
  const baseUrl = mgmt.apiUrl.replace(/\/+$/, "");

  async function request(
    method: PveHttpRequest["method"],
    path: string,
    formParams?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<PveHttpResponse> {
    signal?.throwIfAborted();
    const secret = await resolveSecret(mgmt.apiTokenRef);
    signal?.throwIfAborted();
    const headers: Record<string, string> = {
      Authorization: formatPveAuthHeader(secret),
      Accept: "application/json",
    };
    let body: string | undefined;
    if (formParams !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(formParams).toString();
    }
    return await httpClient({
      method,
      url: `${baseUrl}/api2/json${path}`,
      headers,
      body,
      tlsFingerprint: mgmt.tlsFingerprint,
      signal,
    });
  }

  async function waitForTask(
    upid: string,
    signal?: AbortSignal,
  ): Promise<{ readonly exitstatus: string }> {
    signal?.throwIfAborted();
    const deadline = new AbortController();
    const pollSignal = signal
      ? AbortSignal.any([signal, deadline.signal])
      : deadline.signal;
    const timer = setTimeout(() => {
      deadline.abort(
        new TargetError(
          "proxmox_task_timeout",
          "Timed out waiting for Proxmox VE task completion; the worker may still finish",
          { status: 504 },
        ),
      );
    }, taskTimeoutMs);
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(pollSignal.reason);
    pollSignal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([
        pollTask(upid, pollSignal),
        cancelled.promise,
      ]);
    } finally {
      clearTimeout(timer);
      pollSignal.removeEventListener("abort", onAbort);
    }
  }

  async function pollTask(
    upid: string,
    signal: AbortSignal,
  ): Promise<{ readonly exitstatus: string }> {
    const encodedUpid = encodeURIComponent(upid);
    while (true) {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/tasks/${encodedUpid}/status`,
        undefined,
        signal,
      );
      signal.throwIfAborted();
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_task_poll_failed",
          "Failed to query Proxmox VE task status",
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      const data = parseJsonData<
        { status?: string; exitstatus?: string } | undefined
      >(res.body, res.status);
      if (data?.status === "stopped") {
        if (typeof data.exitstatus !== "string" || !data.exitstatus.trim()) {
          throw new TargetError(
            "proxmox_api_protocol_error",
            "Proxmox VE task stopped without an exit status",
            { status: 502 },
          );
        }
        return { exitstatus: data.exitstatus };
      }
      await sleepWithAbort(pollIntervalMs, signal);
    }
  }

  async function waitForTaskOk(
    response: PveHttpResponse,
    operation: string,
    signal?: AbortSignal,
    alreadyDone?: (detail: string) => boolean,
  ): Promise<void> {
    const { exitstatus } = await waitForTask(requireWorkerId(response), signal);
    if (exitstatus !== "OK" && !alreadyDone?.(exitstatus)) {
      throw new TargetError(
        "proxmox_task_failed",
        `Proxmox VE ${operation} task failed`,
        { status: 502, cause: new Error(exitstatus) },
      );
    }
  }

  return {
    async listContainers(
      signal?: AbortSignal,
    ): Promise<readonly ProxmoxContainerSummary[]> {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/lxc`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_list_failed",
          "Failed to list Proxmox LXC containers via API",
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      const data = parseJsonData<unknown>(res.body, res.status);
      if (!Array.isArray(data)) return [];
      const out: ProxmoxContainerSummary[] = [];
      for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const ctid = Number(rec.vmid);
        if (!Number.isInteger(ctid)) continue;
        const status = mapProxmoxState(String(rec.status ?? "unknown"));
        const name = typeof rec.name === "string" ? rec.name : undefined;
        const tags = typeof rec.tags === "string" ? rec.tags : undefined;
        out.push({
          ctid,
          status,
          ...(name ? { name } : {}),
          ...(tags ? { tags } : {}),
        });
      }
      return out;
    },

    async getStatus(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<ProxmoxStatusResult> {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/lxc/${ctid}/status/current`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (isProxmoxNotFoundError(detail, ctid)) {
          return {
            state: "unknown",
            notFound: true,
            detail: `CT ${ctid} does not exist`,
          };
        }
        return { state: "error", detail };
      }
      const data = parseJsonData<{ status?: string } | undefined>(
        res.body,
        res.status,
      );
      return { state: mapProxmoxState(String(data?.status ?? "unknown")) };
    },

    async getConfig(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<ProxmoxConfigResult> {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/lxc/${ctid}/config`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (isProxmoxNotFoundError(detail, ctid)) {
          return { notFound: true };
        }
        throw new TargetError(
          "proxmox_config_failed",
          `Failed to inspect Proxmox LXC ${ctid} configuration via API`,
          { status: 502, cause: new Error(detail) },
        );
      }
      const data = parseJsonData<Record<string, unknown> | undefined>(
        res.body,
        res.status,
      );
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new TargetError(
          "proxmox_api_protocol_error",
          "Proxmox VE did not return a container configuration",
          { status: 502 },
        );
      }
      const raw: Record<string, string> = {};
      for (const [k, v] of Object.entries(data)) {
        if (v !== undefined && v !== null) raw[k.toLowerCase()] = String(v);
      }
      const unprivileged = data.unprivileged === 1 ||
        data.unprivileged === true ||
        String(data.unprivileged) === "1";
      const config: ProxmoxContainerConfig = {
        ctid,
        unprivileged,
        ...(typeof data.features === "string"
          ? { features: data.features }
          : {}),
        ...(typeof data.description === "string"
          ? { description: data.description }
          : {}),
        ...(typeof data.tags === "string" ? { tags: data.tags } : {}),
        ...(typeof data.net0 === "string" ? { net0: data.net0 } : {}),
        raw,
      };
      return { config };
    },

    async updateConfig(
      ctid: number,
      update: ProxmoxConfigUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      const params: Record<string, string> = {};
      if (update.features !== undefined) params.features = update.features;
      if (update.description !== undefined) {
        params.description = update.description;
      }
      if (update.tags !== undefined) params.tags = update.tags;
      if (update.net0 !== undefined) params.net0 = update.net0;
      if (Object.keys(params).length === 0) return;

      const res = await request(
        "PUT",
        `/nodes/${nodeSegment}/lxc/${ctid}/config`,
        params,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_set_failed",
          `Failed to update Proxmox LXC ${ctid} configuration via API`,
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
    },

    async cloneContainer(
      req: ProxmoxCloneRequest,
      signal?: AbortSignal,
    ): Promise<ProxmoxCloneOutcome> {
      const params: Record<string, string> = {
        newid: String(req.newCtid),
        hostname: req.hostname,
        full: req.cloneMode === "full" ? "1" : "0",
      };
      if (req.description) params.description = req.description;
      if (req.storage && req.cloneMode === "full") {
        params.storage = req.storage;
      }
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${req.templateCtid}/clone`,
        params,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const msg = extractApiErrorDetail(res);
        return {
          ok: false,
          collision: isProxmoxCtidCollisionError(msg),
          message: msg,
        };
      }
      const upid = requireWorkerId(res);
      try {
        const { exitstatus } = await waitForTask(upid, signal);
        if (exitstatus !== "OK") {
          return {
            ok: false,
            collision: isProxmoxCtidCollisionError(exitstatus),
            message: exitstatus,
          };
        }
      } catch (error) {
        throw cloneWaitError(error, node, req.newCtid, upid);
      }
      return { ok: true };
    },

    async startContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${ctid}/status/start`,
        {},
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (/already running/i.test(detail)) return;
        throw new TargetError(
          "proxmox_start_failed",
          `Failed to start Proxmox LXC ${ctid} via API`,
          { status: 502, cause: new Error(detail) },
        );
      }
      await waitForTaskOk(res, "start", signal);
    },

    async shutdownContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${ctid}/status/shutdown`,
        {},
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (isProxmoxNotRunningError(detail, ctid)) return;
        throw new TargetError(
          "proxmox_stop_failed",
          `Failed to shut down Proxmox LXC ${ctid} via API`,
          { status: 502, cause: new Error(detail) },
        );
      }
      await waitForTaskOk(res, "shutdown", signal);
    },

    async stopContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const alreadyStopped = (detail: string) =>
        isProxmoxNotRunningError(detail, ctid) ||
        isProxmoxNotFoundError(detail, ctid);
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${ctid}/status/stop`,
        {},
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (alreadyStopped(detail)) return;
        throw new TargetError(
          "proxmox_stop_failed",
          `Failed to stop Proxmox LXC ${ctid} via API`,
          { status: 502, cause: new Error(detail) },
        );
      }
      await waitForTaskOk(res, "stop", signal, alreadyStopped);
    },

    async destroyContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const alreadyAbsent = (detail: string) =>
        isProxmoxNotFoundError(detail, ctid);
      const res = await request(
        "DELETE",
        `/nodes/${nodeSegment}/lxc/${ctid}?purge=1`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        const detail = extractApiErrorDetail(res);
        if (alreadyAbsent(detail)) return;
        throw new TargetError(
          "proxmox_destroy_failed",
          `Failed to destroy Proxmox LXC ${ctid} via API`,
          { status: 502, cause: new Error(detail) },
        );
      }
      await waitForTaskOk(res, "destroy", signal, alreadyAbsent);
    },

    async discoverGuestIp(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<string | undefined> {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/lxc/${ctid}/interfaces`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) return undefined;
      const data = parseJsonData<unknown>(res.body, res.status);
      return parsePveInterfacesIpv4(data);
    },

    async listSnapshots(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<readonly TargetSnapshot[]> {
      const res = await request(
        "GET",
        `/nodes/${nodeSegment}/lxc/${ctid}/snapshot`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_snapshot_list_failed",
          `Failed to list snapshots for Proxmox LXC ${ctid} via API`,
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      const data = parseJsonData<unknown>(res.body, res.status);
      if (!Array.isArray(data)) return [];
      const out: TargetSnapshot[] = [];
      for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name : "";
        if (!name || name === "current") continue;
        const snaptime = typeof rec.snaptime === "number" &&
            Number.isFinite(rec.snaptime)
          ? rec.snaptime
          : undefined;
        out.push({
          name,
          ...(snaptime !== undefined ? { createdAt: snaptime } : {}),
        });
      }
      return out;
    },

    async createSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<TargetSnapshot> {
      const safeName = validateSnapshotName(name);
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${ctid}/snapshot`,
        { snapname: safeName },
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_snapshot_create_failed",
          `Failed to create snapshot "${safeName}" on Proxmox LXC ${ctid} via API`,
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      await waitForTaskOk(res, "snapshot", signal);
      return { name: safeName, createdAt: Math.floor(Date.now() / 1000) };
    },

    async revertSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<void> {
      const safeName = validateSnapshotName(name);
      const res = await request(
        "POST",
        `/nodes/${nodeSegment}/lxc/${ctid}/snapshot/${
          encodeURIComponent(safeName)
        }/rollback`,
        {},
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_snapshot_revert_failed",
          `Failed to roll back snapshot "${safeName}" on Proxmox LXC ${ctid} via API`,
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      await waitForTaskOk(res, "rollback", signal);
    },

    async deleteSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<void> {
      const safeName = validateSnapshotName(name);
      const res = await request(
        "DELETE",
        `/nodes/${nodeSegment}/lxc/${ctid}/snapshot/${
          encodeURIComponent(safeName)
        }`,
        undefined,
        signal,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new TargetError(
          "proxmox_snapshot_delete_failed",
          `Failed to delete snapshot "${safeName}" on Proxmox LXC ${ctid} via API`,
          {
            status: 502,
            cause: new Error(extractApiErrorDetail(res)),
          },
        );
      }
      await waitForTaskOk(res, "delete snapshot", signal);
    },
  };
}
