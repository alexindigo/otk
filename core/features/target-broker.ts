// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { join } from "@std/path";
import type { TargetScope } from "@otk/protocol";
import {
  TargetError,
  type TargetExecEvent,
  type TargetProvider,
  type TargetPullEvent,
  type TargetRecord,
  type TargetState,
  toSafeTargetError,
  validateTargetForkOverrides,
} from "@otk/target-contract";
import {
  captureOwnedSocket,
  generateBrokerToken,
  removeSocketIfPresent,
  type TargetsDirectory,
  targetSocketName,
  writeBrokerMetadata,
} from "@otk/targets";
import {
  isOperationAllowed,
  type ResolvedCallerTarget,
  type TargetBrokerOperation,
  type TargetsFeature,
} from "./targets.ts";

/** Maximum concurrent in-flight broker jobs per container lease. */
export const DEFAULT_MAX_JOBS_PER_LEASE = 32;
/** Default maximum tar payload accepted by `POST /targets/:id/sync` (256 MiB). */
export const DEFAULT_SYNC_MAX_BYTES = 256 * 1024 * 1024;
/** Default NDJSON heartbeat interval for quiet `exec` streams. */
export const DEFAULT_EXEC_HEARTBEAT_MS = 15_000;
/** Default bounded concurrency for `GET /targets` status probes. */
export const DEFAULT_STATUS_CONCURRENCY = 4;
/** Default per-target timeout for `GET /targets` status probes. */
export const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 3_000;
/** Default short TTL for cached `GET /targets` status entries. */
export const DEFAULT_STATUS_CACHE_TTL_MS = 2_000;

export type TargetJobOperation =
  | "exec"
  | "sync"
  | "pull"
  | "start"
  | "stop"
  | "snapshot"
  | "fork"
  | "destroy";

export interface TargetBrokerProfile {
  readonly scope: TargetScope;
  readonly directory?: TargetsDirectory;
  readonly socketPath?: string;
  readonly stagingDir?: string;
}

export interface TargetBrokerLease {
  readonly leaseID: string;
  readonly socketPath: string;
  readonly brokerPath?: string;
  readonly token: string;
  close(): Promise<void>;
}

export interface TargetBrokerCaller {
  readonly leaseID: string;
  readonly scope: TargetScope;
  readonly token?: string;
}

export interface ActiveTargetJob {
  readonly id: string;
  readonly leaseID: string;
  readonly scope: TargetScope;
  readonly targetID: string;
  readonly poolID?: string;
  readonly operation: TargetJobOperation;
  readonly abort: AbortController;
}

export interface TargetBrokerRequestOptions {
  readonly heartbeatMs?: number;
  readonly maxJobsPerLease?: number;
  readonly defaultSyncMaxBytes?: number;
  readonly statusCache?: TargetStatusCache;
  readonly statusConcurrency?: number;
  readonly statusProbeTimeoutMs?: number;
  readonly onError?: (context: string, error: unknown) => void;
}

export interface TargetBrokerOptions {
  readonly heartbeatMs?: number;
  readonly maxJobsPerLease?: number;
  readonly defaultSyncMaxBytes?: number;
  readonly statusCacheTtlMs?: number;
  readonly statusConcurrency?: number;
  readonly statusProbeTimeoutMs?: number;
  readonly onError?: (context: string, error: unknown) => void;
}

interface CachedTargetState {
  readonly state: TargetState;
  readonly revision: number;
  readonly expiresAt: number;
}

/** Short-lived target state cache invalidated on start, stop, edit, and remove. */
export class TargetStatusCache {
  readonly #entries = new Map<string, CachedTargetState>();

  constructor(readonly ttlMs: number = DEFAULT_STATUS_CACHE_TTL_MS) {}

  get(
    targetID: string,
    revision: number,
    now: number = Date.now(),
  ): TargetState | undefined {
    const entry = this.#entries.get(targetID);
    if (!entry) return undefined;
    if (entry.revision !== revision || entry.expiresAt <= now) {
      this.#entries.delete(targetID);
      return undefined;
    }
    return entry.state;
  }

  set(
    targetID: string,
    revision: number,
    state: TargetState,
    now: number = Date.now(),
  ): void {
    if (this.ttlMs <= 0) return;
    this.#entries.set(targetID, {
      state,
      revision,
      expiresAt: now + this.ttlMs,
    });
  }

  delete(targetID: string): void {
    this.#entries.delete(targetID);
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** Constant-time string comparison over UTF-8 bytes. */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.byteLength, bb.byteLength);
  let diff = ab.byteLength ^ bb.byteLength;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Verify an optional Authorization header against the lease's Bearer token.
 *  - Missing header: allowed on scope-bound Unix listeners for v1 live-upgrade compat.
 *  - Present header: MUST match `Bearer <expectedToken>` in constant time. */
export function verifyBrokerAuthorization(
  header: string | null,
  expectedToken: string | undefined,
): boolean {
  if (header === null) return true;
  if (!expectedToken) return false;
  if (!header.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length);
  if (!presented) return false;
  return constantTimeEqual(presented, expectedToken);
}

/** Map `items` with a strict upper bound on concurrent in-flight promises. */
export async function mapBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workers = Math.min(Math.max(1, Math.floor(limit)), items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}

export interface BoundedByteStreamOptions {
  /** Whether to call `source.cancel()` when stopping early. Defaults to `false`
   *  because cancelling a `Deno.serve` HTTP `Request.body` mid-upload causes
   *  Hyper to drain-spin the remainder of the body on the main thread; releasing
   *  the reader lock and replying with `Connection: close` stops reading cleanly. */
  readonly cancelSource?: boolean;
}

/** Wrap a ReadableStream so reading more than `maxBytes` fails immediately with HTTP 413 TargetError. */
export function createBoundedByteStream(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  options: BoundedByteStreamOptions = {},
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const cancelSource = options.cancelSource === true;
  let total = 0;
  let finished = false;
  const finishSource = async (reason?: unknown): Promise<void> => {
    if (finished) return;
    finished = true;
    if (cancelSource) {
      await reader.cancel(reason).catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        await finishSource(error);
        controller.error(error);
        return;
      }
      if (chunk.done) {
        await finishSource();
        controller.close();
        return;
      }
      const value = chunk.value;
      total += value.byteLength;
      if (total > maxBytes) {
        const limitError = new TargetError(
          "payload_too_large",
          `Sync payload exceeds limit of ${maxBytes} bytes`,
          { status: 413 },
        );
        await finishSource(limitError);
        controller.error(limitError);
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await finishSource(reason);
    },
  }, new CountQueuingStrategy({ highWaterMark: 1 }));
}

/** Clone a Response with `Connection: close` so early-rejected streaming uploads
 *  terminate cleanly instead of keeping the HTTP/1.1 connection open to drain. */
export function withConnectionClose(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("connection", "close");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Return true if any non-destroy broker job is currently active for `targetID`. */
export function hasActiveBrokerJob(
  activeJobs: ReadonlyMap<string, ActiveTargetJob>,
  targetID: string,
): boolean {
  for (const active of activeJobs.values()) {
    if (active.operation !== "destroy" && active.targetID === targetID) {
      return true;
    }
  }
  return false;
}

/** Return true for expected pool/scope contention errors (HTTP 429) that should log concisely. */
export function isExpectedLimitError(error: unknown): error is TargetError {
  return error instanceof TargetError &&
    (error.code === "pool_limit" || error.code === "scope_limit");
}

/** Format a single-line broker error summary without stack-trace spam. */
export function formatBrokerError(context: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `target-broker ${context}: ${message}`;
}

function defaultOnError(context: string, error: unknown): void {
  if (isExpectedLimitError(error)) {
    console.warn(formatBrokerError(context, error));
    return;
  }
  console.error(`target-broker ${context}:`, error);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(
  message: string,
  status: number,
  code?: string,
): Response {
  return jsonResponse(
    code ? { error: message, code } : { error: message },
    status,
  );
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function resolveTargetForOperation(
  feature: TargetsFeature,
  scope: TargetScope,
  targetID: string,
  operation: TargetBrokerOperation,
  onError: (context: string, error: unknown) => void,
):
  | {
    readonly ok: true;
    readonly resolved: ResolvedCallerTarget;
  }
  | { readonly ok: false; readonly response: Response } {
  const result = feature.resolveForCaller(scope, targetID);
  if (!result.ok) {
    if (result.reason === "unavailable") {
      onError(
        `provider-unavailable:${targetID}`,
        new Error(`Target provider unavailable: ${result.providerKind}`),
      );
      return {
        ok: false,
        response: errorResponse("Target unavailable", 503, "unavailable"),
      };
    }
    return {
      ok: false,
      response: errorResponse("Target not found", 404, "not_found"),
    };
  }
  if (!isOperationAllowed(result.resolved.kind, operation)) {
    if (operation === "destroy") {
      if (result.resolved.kind === "static") {
        return {
          ok: false,
          response: errorResponse(
            "Static targets cannot be destroyed",
            403,
            "cannot_destroy_static",
          ),
        };
      }
      return {
        ok: false,
        response: errorResponse(
          "Pool targets cannot be destroyed",
          403,
          "cannot_destroy_pool",
        ),
      };
    }
    if (operation === "fork") {
      return {
        ok: false,
        response: errorResponse(
          "Target does not support fork",
          403,
          "mode_not_supported",
        ),
      };
    }
    if (result.resolved.kind === "pool") {
      return {
        ok: false,
        response: errorResponse(
          "Pool targets only support fork; fork an instance first",
          403,
          "pool_operation_forbidden",
        ),
      };
    }
    return {
      ok: false,
      response: errorResponse(
        "Operation not allowed for this target",
        403,
        "operation_forbidden",
      ),
    };
  }
  return { ok: true, resolved: result.resolved };
}

function registerJob(
  activeJobs: Map<string, ActiveTargetJob>,
  caller: TargetBrokerCaller,
  targetID: string,
  operation: TargetJobOperation,
  requestSignal: AbortSignal,
  maxJobsPerLease: number,
  poolID?: string,
):
  | {
    readonly ok: true;
    readonly job: ActiveTargetJob;
    readonly release: () => void;
  }
  | { readonly ok: false; readonly response: Response } {
  let leaseCount = 0;
  for (const existing of activeJobs.values()) {
    if (existing.leaseID === caller.leaseID) {
      leaseCount++;
      if (leaseCount >= maxJobsPerLease) {
        return {
          ok: false,
          response: errorResponse(
            "Too many concurrent target jobs",
            429,
            "too_many_jobs",
          ),
        };
      }
    }
  }
  const id = crypto.randomUUID();
  const abort = new AbortController();
  const job: ActiveTargetJob = {
    id,
    leaseID: caller.leaseID,
    scope: caller.scope,
    targetID,
    ...(poolID ? { poolID } : {}),
    operation,
    abort,
  };
  activeJobs.set(id, job);
  const onRequestAbort = () => abort.abort();
  if (requestSignal.aborted) {
    abort.abort();
  } else {
    requestSignal.addEventListener("abort", onRequestAbort, { once: true });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeJobs.delete(id);
    requestSignal.removeEventListener("abort", onRequestAbort);
    if (!abort.signal.aborted) abort.abort();
  };
  return { ok: true, job, release };
}

/** Sanitize a streamed error event so raw host stderr/URIs/IPs never cross the Unix socket. */
export function sanitizeStreamEvent(
  event: TargetExecEvent | TargetPullEvent,
  context: string,
  onError: (context: string, error: unknown) => void,
): Record<string, unknown> {
  if (event.t !== "error") {
    return event as unknown as Record<string, unknown>;
  }
  if (typeof event.code === "string" && event.code.length > 0) {
    return { t: "error", code: event.code, message: event.message };
  }
  if (event.message === "Command aborted" || event.message === "Pull aborted") {
    return {
      t: "error",
      code: "cancelled",
      message: "Target operation cancelled",
    };
  }
  onError(context, new Error(event.message));
  return {
    t: "error",
    code: "target_error",
    message: "Target operation failed",
  };
}

interface NdjsonStreamOptions<T> {
  readonly iterable: AsyncIterable<T>;
  readonly initialEvent?: Record<string, unknown>;
  readonly heartbeatMs?: number;
  readonly sanitize?: (event: T) => Record<string, unknown>;
  readonly onStreamError?: (
    error: unknown,
  ) => { readonly code: string; readonly safeMessage: string };
  readonly onFinally?: () => void;
}

/** Pull-driven NDJSON stream with true consumer backpressure, optional heartbeat, and clean cancel(). */
export function ndjsonStream<T>(options: NdjsonStreamOptions<T>): Response {
  const {
    iterable,
    initialEvent,
    heartbeatMs,
    sanitize,
    onStreamError,
    onFinally,
  } = options;
  const encoder = new TextEncoder();
  const iterator = iterable[Symbol.asyncIterator]();
  let initialSent = initialEvent === undefined;
  let pendingNext: Promise<IteratorResult<T>> | undefined;
  let finalized = false;
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeCancel: (() => void) | undefined;

  const encodeLine = (value: unknown): Uint8Array =>
    encoder.encode(JSON.stringify(value) + "\n");

  const clearHeartbeatTimer = () => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
    const wake = wakeCancel;
    wakeCancel = undefined;
    wake?.();
  };

  const finalize = async (closeIterator: boolean): Promise<void> => {
    if (finalized) return;
    finalized = true;
    clearHeartbeatTimer();
    onFinally?.();
    if (closeIterator) {
      pendingNext?.catch(() => {});
      pendingNext = undefined;
      try {
        await iterator.return?.();
      } catch {
        // Ignore cleanup errors on cancelled streams.
      }
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finalized) return;
      if (!initialSent) {
        initialSent = true;
        controller.enqueue(encodeLine(initialEvent));
        return;
      }
      if (!pendingNext) {
        pendingNext = iterator.next();
      }
      type Outcome =
        | { readonly kind: "next"; readonly result: IteratorResult<T> }
        | { readonly kind: "error"; readonly error: unknown }
        | { readonly kind: "ping" }
        | { readonly kind: "cancelled" };

      let outcome: Outcome;
      if (heartbeatMs && heartbeatMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        outcome = await new Promise<Outcome>((resolve) => {
          wakeCancel = () => resolve({ kind: "cancelled" });
          timer = setTimeout(() => resolve({ kind: "ping" }), heartbeatMs);
          activeTimer = timer;
          pendingNext!.then(
            (result) => resolve({ kind: "next", result }),
            (error) => resolve({ kind: "error", error }),
          );
        });
        if (timer !== undefined) clearTimeout(timer);
        if (activeTimer === timer) activeTimer = undefined;
        wakeCancel = undefined;
      } else {
        try {
          const result = await pendingNext;
          outcome = { kind: "next", result };
        } catch (error) {
          outcome = { kind: "error", error };
        }
      }

      if (finalized || outcome.kind === "cancelled") return;
      if (outcome.kind === "ping") {
        controller.enqueue(encodeLine({ t: "ping" }));
        return;
      }
      pendingNext = undefined;
      if (outcome.kind === "error") {
        const safe = onStreamError
          ? onStreamError(outcome.error)
          : toSafeTargetError(outcome.error);
        controller.enqueue(
          encodeLine({
            t: "error",
            code: safe.code,
            message: safe.safeMessage,
          }),
        );
        controller.close();
        await finalize(false);
        return;
      }
      if (outcome.result.done) {
        controller.close();
        await finalize(false);
        return;
      }
      const event = sanitize
        ? sanitize(outcome.result.value)
        : outcome.result.value;
      controller.enqueue(encodeLine(event));
    },
    async cancel() {
      await finalize(true);
    },
  }, new CountQueuingStrategy({ highWaterMark: 1 }));

  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson; charset=utf-8" },
  });
}

async function probeTargetState(
  target: TargetRecord,
  provider: TargetProvider | undefined,
  options: {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly cache?: TargetStatusCache;
    readonly onError: (context: string, error: unknown) => void;
  },
): Promise<TargetState> {
  if (!provider) return "unknown";
  const cached = options.cache?.get(target.id, target.revision);
  if (cached !== undefined) return cached;

  const probeAbort = new AbortController();
  const onParentAbort = () => probeAbort.abort();
  if (options.signal.aborted) {
    probeAbort.abort();
  } else {
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => probeAbort.abort(), options.timeoutMs);
  try {
    const status = await provider.status(target, probeAbort.signal);
    options.cache?.set(target.id, target.revision, status.state);
    return status.state;
  } catch (error) {
    if (!options.signal.aborted) {
      options.onError(`list-status:${target.id}`, error);
      options.cache?.set(target.id, target.revision, "unknown");
    }
    return "unknown";
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onParentAbort);
  }
}

async function runTrackedJob(
  activeJobs: Map<string, ActiveTargetJob>,
  caller: TargetBrokerCaller,
  targetID: string,
  operation: TargetJobOperation,
  requestSignal: AbortSignal,
  maxJobsPerLease: number,
  context: string,
  onError: (context: string, error: unknown) => void,
  fn: (job: ActiveTargetJob) => Promise<Response>,
  poolID?: string,
): Promise<Response> {
  const tracked = registerJob(
    activeJobs,
    caller,
    targetID,
    operation,
    requestSignal,
    maxJobsPerLease,
    poolID,
  );
  if (!tracked.ok) return tracked.response;
  try {
    return await fn(tracked.job);
  } catch (error) {
    onError(context, error);
    const safe = toSafeTargetError(error);
    return errorResponse(safe.safeMessage, safe.status, safe.code);
  } finally {
    tracked.release();
  }
}

function brokerVolumeConfig(
  provider: TargetProvider,
  config: Readonly<Record<string, unknown>>,
) {
  const { dropletId, volumeId, volumeSnapshotId, region, mount } = provider
    .publicConfig(config);
  if (typeof volumeId !== "string") return undefined;
  return { dropletId, volumeId, volumeSnapshotId, region, mount };
}

function requireSnapshotCapability(
  target: TargetRecord,
  provider: TargetProvider,
  op: "list" | "create" | "revert" | "delete",
): Response | undefined {
  if (!provider.snapshots) {
    return errorResponse(
      "Target provider does not support snapshots",
      403,
      "capability_disabled",
    );
  }
  if (!target.capabilities.snapshots?.[op]) {
    return errorResponse(
      `Snapshot ${op} capability is not enabled`,
      403,
      "capability_disabled",
    );
  }
  return undefined;
}

/** Transport-independent HTTP handler for container compute-target requests. */
export async function answerTargetBrokerRequest(
  request: Request,
  caller: TargetBrokerCaller,
  feature: TargetsFeature,
  activeJobs: Map<string, ActiveTargetJob>,
  options: TargetBrokerRequestOptions = {},
): Promise<Response> {
  const onError = options.onError ?? defaultOnError;
  const maxJobsPerLease = options.maxJobsPerLease ?? DEFAULT_MAX_JOBS_PER_LEASE;
  const defaultSyncMaxBytes = options.defaultSyncMaxBytes ??
    DEFAULT_SYNC_MAX_BYTES;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_EXEC_HEARTBEAT_MS;
  const statusConcurrency = options.statusConcurrency ??
    DEFAULT_STATUS_CONCURRENCY;
  const statusProbeTimeoutMs = options.statusProbeTimeoutMs ??
    DEFAULT_STATUS_PROBE_TIMEOUT_MS;
  const statusCache = options.statusCache;

  if (
    !verifyBrokerAuthorization(
      request.headers.get("authorization"),
      caller.token,
    )
  ) {
    return errorResponse("Unauthorized", 401, "unauthorized");
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const { scope } = caller;

  if (request.method === "GET" && path === "/ready") {
    return new Response("otk-targets-v1\n", { status: 200 });
  }

  if (request.method === "GET" && path === "/targets") {
    const granted = feature.targetsForScope(scope);
    const forks = feature.readyForksForScope(scope);
    const staticAndPoolItems = await mapBoundedConcurrency(
      granted,
      statusConcurrency,
      async (target) => {
        const provider = feature.provider(target.provider);
        const workspace = provider?.workspaceOf(target.config) ?? "";
        const mode = target.mode === "pool" ? "pool" : "static";
        if (mode === "pool") {
          return {
            id: target.id,
            label: target.label,
            provider: target.provider,
            mode,
            state: "pool",
            capacity: feature.poolCapacity(target),
            workspace,
            capabilities: target.capabilities,
          };
        }
        const state = await probeTargetState(target, provider, {
          signal: request.signal,
          timeoutMs: statusProbeTimeoutMs,
          cache: statusCache,
          onError,
        });
        return {
          id: target.id,
          label: target.label,
          provider: target.provider,
          mode,
          state,
          workspace,
          capabilities: target.capabilities,
        };
      },
    );
    const forkItems = await mapBoundedConcurrency(
      forks,
      statusConcurrency,
      async ({ fork, target }) => {
        const provider = feature.provider(target.provider);
        const workspace = provider?.workspaceOf(target.config) ?? "";
        const state = await probeTargetState(target, provider, {
          signal: request.signal,
          timeoutMs: statusProbeTimeoutMs,
          cache: statusCache,
          onError,
        });
        return {
          id: fork.id,
          label: fork.label,
          mode: "fork",
          poolID: fork.poolID,
          ttlExpiresAt: fork.ttlExpiresAt,
          state,
          workspace,
          capabilities: target.capabilities,
        };
      },
    );
    return jsonResponse({ targets: [...staticAndPoolItems, ...forkItems] });
  }

  const parts = path.split("/").filter(Boolean);

  if (
    request.method === "POST" && parts[0] === "jobs" && parts.length === 3 &&
    parts[2] === "cancel"
  ) {
    const jobID = decodeSegment(parts[1]);
    if (!jobID) {
      return errorResponse("Job not found", 404, "not_found");
    }
    const job = activeJobs.get(jobID);
    if (!job || job.leaseID !== caller.leaseID) {
      return errorResponse("Job not found", 404, "not_found");
    }
    job.abort.abort();
    return jsonResponse({ cancelled: true });
  }

  if (
    request.method === "DELETE" && parts[0] === "targets" && parts.length === 2
  ) {
    const targetID = decodeSegment(parts[1]);
    if (!targetID) {
      return errorResponse("Invalid target ID", 400, "invalid_request");
    }
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "destroy",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    return await runTrackedJob(
      activeJobs,
      caller,
      targetID,
      "destroy",
      request.signal,
      maxJobsPerLease,
      `destroy:${targetID}`,
      onError,
      async (job) => {
        const fresh = resolveTargetForOperation(
          feature,
          scope,
          targetID,
          "destroy",
          onError,
        );
        if (!fresh.ok) return fresh.response;
        const volume = brokerVolumeConfig(
          fresh.resolved.provider,
          fresh.resolved.target.config,
        );
        await feature.destroyFork(targetID, { signal: job.abort.signal });
        statusCache?.delete(targetID);
        return jsonResponse({
          id: targetID,
          destroyed: true,
          ...(volume
            ? {
              dropletId: volume.dropletId,
              volumeId: volume.volumeId,
              dropletDeleted: true,
              volumeDeleted: true,
            }
            : {}),
        });
      },
      admitted.resolved.poolID,
    );
  }

  if (parts[0] !== "targets" || parts.length < 3) {
    return errorResponse(
      "Unknown compute target broker route",
      404,
      "not_found",
    );
  }
  const targetID = decodeSegment(parts[1]);
  if (!targetID) {
    return errorResponse("Invalid target ID", 400, "invalid_request");
  }
  const action = parts[2];

  const handleError = (context: string, error: unknown): Response => {
    onError(context, error);
    const safe = toSafeTargetError(error);
    return errorResponse(safe.safeMessage, safe.status, safe.code);
  };

  if (request.method === "POST" && action === "fork" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "fork",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    return await runTrackedJob(
      activeJobs,
      caller,
      targetID,
      "fork",
      request.signal,
      maxJobsPerLease,
      `fork:${targetID}`,
      onError,
      async (job) => {
        let body: Record<string, unknown> = {};
        const rawText = await request.text();
        if (rawText.trim()) {
          let parsed: unknown;
          try {
            parsed = parseJson(rawText);
          } catch {
            return errorResponse(
              "Expected JSON body for fork",
              400,
              "invalid_request",
            );
          }
          if (
            typeof parsed !== "object" || parsed === null ||
            Array.isArray(parsed)
          ) {
            return errorResponse(
              "Expected JSON object for fork",
              400,
              "invalid_request",
            );
          }
          body = parsed as Record<string, unknown>;
        }
        if (body.name !== undefined && typeof body.name !== "string") {
          return errorResponse(
            "fork name must be a string",
            400,
            "invalid_request",
          );
        }
        if (
          body.ttlHours !== undefined &&
          (typeof body.ttlHours !== "number" ||
            !Number.isFinite(body.ttlHours) || body.ttlHours <= 0)
        ) {
          return errorResponse(
            "ttlHours must be a positive number",
            400,
            "invalid_request",
          );
        }
        const overrides = validateTargetForkOverrides(body.overrides);
        // Re-check live grant and pool mode after awaiting request body.
        const fresh = resolveTargetForOperation(
          feature,
          scope,
          targetID,
          "fork",
          onError,
        );
        if (!fresh.ok) return fresh.response;
        if (job.abort.signal.aborted) {
          return errorResponse(
            "Target operation cancelled",
            499,
            "cancelled",
          );
        }
        const created = await feature.forkFromPool(scope, targetID, {
          name: body.name,
          ttlHours: body.ttlHours,
          overrides,
          signal: job.abort.signal,
        });
        return jsonResponse({
          id: created.fork.id,
          poolID: created.fork.poolID,
          label: created.fork.label,
          state: created.fork.state,
          workspace: created.workspace,
          ttlExpiresAt: created.fork.ttlExpiresAt,
          ...brokerVolumeConfig(fresh.resolved.provider, created.fork.config),
        }, 201);
      },
      admitted.resolved.poolID,
    );
  }

  if (request.method === "GET" && action === "status" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "status",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    try {
      const status = await admitted.resolved.provider.status(
        admitted.resolved.target,
        request.signal,
      );
      statusCache?.set(
        admitted.resolved.target.id,
        admitted.resolved.target.revision,
        status.state,
      );
      return jsonResponse({
        id: status.id,
        state: status.state,
        workspace: status.workspace,
        ...(status.detail ? { detail: status.detail } : {}),
        ...brokerVolumeConfig(
          admitted.resolved.provider,
          admitted.resolved.target.config,
        ),
      });
    } catch (error) {
      return handleError(`status:${targetID}`, error);
    }
  }

  if (request.method === "POST" && action === "start" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "start",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    return await runTrackedJob(
      activeJobs,
      caller,
      targetID,
      "start",
      request.signal,
      maxJobsPerLease,
      `start:${targetID}`,
      onError,
      async (job) => {
        const fresh = resolveTargetForOperation(
          feature,
          scope,
          targetID,
          "start",
          onError,
        );
        if (!fresh.ok) return fresh.response;
        if (
          !fresh.resolved.target.capabilities.lifecycle?.start ||
          !fresh.resolved.provider.start
        ) {
          return errorResponse(
            "Target start capability is not enabled",
            403,
            "capability_disabled",
          );
        }
        if (fresh.resolved.kind === "fork") {
          feature.touchForkActivity(targetID);
        }
        try {
          await fresh.resolved.provider.start(
            fresh.resolved.target,
            job.abort.signal,
          );
        } finally {
          if (fresh.resolved.kind === "fork") {
            feature.touchForkActivity(targetID);
          }
        }
        statusCache?.delete(targetID);
        return jsonResponse({ ok: true });
      },
      admitted.resolved.poolID,
    );
  }

  if (request.method === "POST" && action === "stop" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "stop",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    return await runTrackedJob(
      activeJobs,
      caller,
      targetID,
      "stop",
      request.signal,
      maxJobsPerLease,
      `stop:${targetID}`,
      onError,
      async (job) => {
        const fresh = resolveTargetForOperation(
          feature,
          scope,
          targetID,
          "stop",
          onError,
        );
        if (!fresh.ok) return fresh.response;
        if (
          !fresh.resolved.target.capabilities.lifecycle?.stop ||
          !fresh.resolved.provider.stop
        ) {
          return errorResponse(
            "Target stop capability is not enabled",
            403,
            "capability_disabled",
          );
        }
        await fresh.resolved.provider.stop(
          fresh.resolved.target,
          job.abort.signal,
        );
        statusCache?.delete(targetID);
        return jsonResponse({ ok: true });
      },
      admitted.resolved.poolID,
    );
  }

  if (request.method === "POST" && action === "exec" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "exec",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    const tracked = registerJob(
      activeJobs,
      caller,
      targetID,
      "exec",
      request.signal,
      maxJobsPerLease,
      admitted.resolved.poolID,
    );
    if (!tracked.ok) return tracked.response;
    let handoff = false;
    try {
      let body: Record<string, unknown>;
      try {
        body = await request.json() as Record<string, unknown>;
      } catch {
        return errorResponse(
          "Expected JSON body for exec",
          400,
          "invalid_request",
        );
      }
      if (body.detach) {
        return errorResponse(
          "Detached exec is not supported",
          400,
          "invalid_request",
        );
      }
      if (
        !Array.isArray(body.argv) || body.argv.length === 0 ||
        !body.argv.every((item) => typeof item === "string")
      ) {
        return errorResponse(
          "exec requires a non-empty string argv array",
          400,
          "invalid_request",
        );
      }
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      let env: Record<string, string> | undefined;
      if (body.env !== undefined) {
        if (
          typeof body.env !== "object" || body.env === null ||
          Array.isArray(body.env)
        ) {
          return errorResponse(
            "exec env must be a string map",
            400,
            "invalid_request",
          );
        }
        env = {};
        for (const [k, v] of Object.entries(body.env)) {
          if (typeof v !== "string") {
            return errorResponse(
              `exec env ${k} must be a string`,
              400,
              "invalid_request",
            );
          }
          env[k] = v;
        }
      }
      // Re-check live grant after awaiting the request body.
      const fresh = resolveTargetForOperation(
        feature,
        scope,
        targetID,
        "exec",
        onError,
      );
      if (!fresh.ok) return fresh.response;
      if (tracked.job.abort.signal.aborted) {
        return errorResponse(
          "Target operation cancelled",
          499,
          "cancelled",
        );
      }
      if (fresh.resolved.kind === "fork") {
        feature.touchForkActivity(targetID);
      }
      const iterable = fresh.resolved.provider.exec(fresh.resolved.target, {
        argv: body.argv,
        cwd,
        env,
        signal: tracked.job.abort.signal,
      });
      const touchOnExit = fresh.resolved.kind === "fork";
      handoff = true;
      return ndjsonStream({
        iterable,
        initialEvent: { t: "job", id: tracked.job.id },
        heartbeatMs,
        sanitize: (event) =>
          sanitizeStreamEvent(event, `exec:${targetID}`, onError),
        onStreamError: (error) => {
          onError(`exec:${targetID}`, error);
          return toSafeTargetError(error);
        },
        onFinally: () => {
          if (touchOnExit) feature.touchForkActivity(targetID);
          tracked.release();
        },
      });
    } catch (error) {
      return handleError(`exec:${targetID}`, error);
    } finally {
      if (!handoff) tracked.release();
    }
  }

  if (request.method === "POST" && action === "sync" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "sync",
      onError,
    );
    if (!admitted.ok) return withConnectionClose(admitted.response);
    if (!request.body) {
      return withConnectionClose(
        errorResponse(
          "sync requires a tar request body",
          400,
          "invalid_request",
        ),
      );
    }
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (
        Number.isFinite(contentLength) && contentLength > defaultSyncMaxBytes
      ) {
        // Do not call request.body.cancel(): on Deno.serve that triggers
        // Hyper's unbounded body drain loop on the main thread. Reply with
        // Connection: close so the client immediately stops uploading.
        return withConnectionClose(
          errorResponse(
            `Sync payload exceeds limit of ${defaultSyncMaxBytes} bytes`,
            413,
            "payload_too_large",
          ),
        );
      }
    }
    const tracked = registerJob(
      activeJobs,
      caller,
      targetID,
      "sync",
      request.signal,
      maxJobsPerLease,
      admitted.resolved.poolID,
    );
    if (!tracked.ok) return withConnectionClose(tracked.response);
    let touchOnExit = false;
    try {
      const fresh = resolveTargetForOperation(
        feature,
        scope,
        targetID,
        "sync",
        onError,
      );
      if (!fresh.ok) return withConnectionClose(fresh.response);
      if (fresh.resolved.kind === "fork") {
        touchOnExit = true;
        feature.touchForkActivity(targetID);
      }
      const subdir = url.searchParams.get("subdir") || undefined;
      const bounded = createBoundedByteStream(
        request.body,
        defaultSyncMaxBytes,
      );
      const result = await fresh.resolved.provider.sync(fresh.resolved.target, {
        subdir,
        stream: bounded,
        maxBytes: defaultSyncMaxBytes,
        signal: tracked.job.abort.signal,
      });
      return jsonResponse(result);
    } catch (error) {
      return withConnectionClose(handleError(`sync:${targetID}`, error));
    } finally {
      if (touchOnExit) feature.touchForkActivity(targetID);
      tracked.release();
    }
  }

  if (request.method === "GET" && action === "pull" && parts.length === 3) {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "pull",
      onError,
    );
    if (!admitted.ok) return admitted.response;
    const remotePath = url.searchParams.get("path");
    if (!remotePath) {
      return errorResponse(
        "pull requires a path query parameter",
        400,
        "invalid_request",
      );
    }
    const tracked = registerJob(
      activeJobs,
      caller,
      targetID,
      "pull",
      request.signal,
      maxJobsPerLease,
      admitted.resolved.poolID,
    );
    if (!tracked.ok) return tracked.response;
    let handoff = false;
    try {
      const fresh = resolveTargetForOperation(
        feature,
        scope,
        targetID,
        "pull",
        onError,
      );
      if (!fresh.ok) return fresh.response;
      if (fresh.resolved.kind === "fork") {
        feature.touchForkActivity(targetID);
      }
      const iterable = fresh.resolved.provider.pull(fresh.resolved.target, {
        path: remotePath,
        signal: tracked.job.abort.signal,
      });
      const touchOnExit = fresh.resolved.kind === "fork";
      handoff = true;
      return ndjsonStream({
        iterable,
        sanitize: (event) =>
          sanitizeStreamEvent(event, `pull:${targetID}`, onError),
        onStreamError: (error) => {
          onError(`pull:${targetID}`, error);
          return toSafeTargetError(error);
        },
        onFinally: () => {
          if (touchOnExit) feature.touchForkActivity(targetID);
          tracked.release();
        },
      });
    } catch (error) {
      return handleError(`pull:${targetID}`, error);
    } finally {
      if (!handoff) tracked.release();
    }
  }

  if (action === "snapshots") {
    const admitted = resolveTargetForOperation(
      feature,
      scope,
      targetID,
      "snapshot",
      onError,
    );
    if (!admitted.ok) return admitted.response;

    if (request.method === "GET" && parts.length === 3) {
      return await runTrackedJob(
        activeJobs,
        caller,
        targetID,
        "snapshot",
        request.signal,
        maxJobsPerLease,
        `snapshot-list:${targetID}`,
        onError,
        async (job) => {
          const fresh = resolveTargetForOperation(
            feature,
            scope,
            targetID,
            "snapshot",
            onError,
          );
          if (!fresh.ok) return fresh.response;
          const denied = requireSnapshotCapability(
            fresh.resolved.target,
            fresh.resolved.provider,
            "list",
          );
          if (denied) return denied;
          if (fresh.resolved.kind === "fork") {
            feature.touchForkActivity(targetID);
          }
          let snapshots;
          try {
            snapshots = await fresh.resolved.provider.snapshots!.list(
              fresh.resolved.target,
              job.abort.signal,
            );
          } finally {
            if (fresh.resolved.kind === "fork") {
              feature.touchForkActivity(targetID);
            }
          }
          return jsonResponse({ snapshots });
        },
        admitted.resolved.poolID,
      );
    }

    if (request.method === "POST" && parts.length === 3) {
      return await runTrackedJob(
        activeJobs,
        caller,
        targetID,
        "snapshot",
        request.signal,
        maxJobsPerLease,
        `snapshot-create:${targetID}`,
        onError,
        async (job) => {
          const body = await request.json().catch(() => ({})) as Record<
            string,
            unknown
          >;
          if (typeof body.name !== "string" || !body.name.trim()) {
            return errorResponse(
              "Snapshot create requires a name",
              400,
              "invalid_request",
            );
          }
          // Re-check live grant and snapshot capability after awaiting body.
          const fresh = resolveTargetForOperation(
            feature,
            scope,
            targetID,
            "snapshot",
            onError,
          );
          if (!fresh.ok) return fresh.response;
          if (job.abort.signal.aborted) {
            return errorResponse(
              "Target operation cancelled",
              499,
              "cancelled",
            );
          }
          const denied = requireSnapshotCapability(
            fresh.resolved.target,
            fresh.resolved.provider,
            "create",
          );
          if (denied) return denied;
          if (fresh.resolved.kind === "fork") {
            feature.touchForkActivity(targetID);
          }
          let created;
          try {
            created = await fresh.resolved.provider.snapshots!.create(
              fresh.resolved.target,
              body.name.trim(),
              job.abort.signal,
            );
          } finally {
            if (fresh.resolved.kind === "fork") {
              feature.touchForkActivity(targetID);
            }
          }
          return jsonResponse(created, 201);
        },
        admitted.resolved.poolID,
      );
    }

    if (
      request.method === "POST" && parts.length === 5 &&
      parts[4] === "revert"
    ) {
      const name = decodeSegment(parts[3]);
      if (!name) {
        return errorResponse("Invalid snapshot name", 400, "invalid_request");
      }
      return await runTrackedJob(
        activeJobs,
        caller,
        targetID,
        "snapshot",
        request.signal,
        maxJobsPerLease,
        `snapshot-revert:${targetID}`,
        onError,
        async (job) => {
          const fresh = resolveTargetForOperation(
            feature,
            scope,
            targetID,
            "snapshot",
            onError,
          );
          if (!fresh.ok) return fresh.response;
          const denied = requireSnapshotCapability(
            fresh.resolved.target,
            fresh.resolved.provider,
            "revert",
          );
          if (denied) return denied;
          if (fresh.resolved.kind === "fork") {
            feature.touchForkActivity(targetID);
          }
          try {
            await fresh.resolved.provider.snapshots!.revert(
              fresh.resolved.target,
              name,
              job.abort.signal,
            );
          } finally {
            if (fresh.resolved.kind === "fork") {
              feature.touchForkActivity(targetID);
            }
          }
          statusCache?.delete(targetID);
          return jsonResponse({ ok: true });
        },
        admitted.resolved.poolID,
      );
    }

    if (request.method === "DELETE" && parts.length === 4) {
      const name = decodeSegment(parts[3]);
      if (!name) {
        return errorResponse("Invalid snapshot name", 400, "invalid_request");
      }
      return await runTrackedJob(
        activeJobs,
        caller,
        targetID,
        "snapshot",
        request.signal,
        maxJobsPerLease,
        `snapshot-delete:${targetID}`,
        onError,
        async (job) => {
          const fresh = resolveTargetForOperation(
            feature,
            scope,
            targetID,
            "snapshot",
            onError,
          );
          if (!fresh.ok) return fresh.response;
          const denied = requireSnapshotCapability(
            fresh.resolved.target,
            fresh.resolved.provider,
            "delete",
          );
          if (denied) return denied;
          if (fresh.resolved.kind === "fork") {
            feature.touchForkActivity(targetID);
          }
          try {
            await fresh.resolved.provider.snapshots!.delete(
              fresh.resolved.target,
              name,
              job.abort.signal,
            );
          } finally {
            if (fresh.resolved.kind === "fork") {
              feature.touchForkActivity(targetID);
            }
          }
          return jsonResponse({ ok: true });
        },
        admitted.resolved.poolID,
      );
    }
  }

  return errorResponse(
    "Unknown compute target broker operation",
    404,
    "not_found",
  );
}

/** One service lifetime owns all container Unix-socket broker endpoints. */
export class TargetBroker {
  readonly #leases = new Set<TargetBrokerLease>();
  readonly #activeJobs = new Map<string, ActiveTargetJob>();
  readonly #statusCache: TargetStatusCache;
  readonly #options: TargetBrokerOptions;
  readonly #removeHooks: () => void;
  #closed = false;

  constructor(
    readonly feature: TargetsFeature,
    options: TargetBrokerOptions = {},
  ) {
    this.#options = options;
    this.#statusCache = new TargetStatusCache(
      options.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS,
    );
    this.#removeHooks = feature.addHooks({
      onRevoke: (scope, targetID) => this.cancelScopeTarget(scope, targetID),
      onRemove: (targetID) => {
        this.#statusCache.delete(targetID);
        this.cancelTarget(targetID);
      },
      onEdit: (targetID, changedSecurityFields) => {
        this.#statusCache.delete(targetID);
        if (changedSecurityFields.length > 0) {
          this.cancelTarget(targetID);
        }
      },
    });
  }

  /** Read current grants and scope liveness without coupling brokers to provider kinds. */
  grantedTargetsForScope(scope: TargetScope): readonly TargetRecord[] {
    return this.feature.targetsForScope(scope);
  }

  /** Return true if any non-destroy broker job is currently active for `targetID`. */
  hasActiveWork(targetID: string): boolean {
    return hasActiveBrokerJob(this.#activeJobs, targetID);
  }

  cancelScopeTarget(scope: TargetScope, targetID: string): void {
    for (const active of this.#activeJobs.values()) {
      if (
        active.operation !== "destroy" &&
        (active.targetID === targetID || active.poolID === targetID) &&
        active.scope.kind === scope.kind &&
        active.scope.id === scope.id
      ) {
        active.abort.abort();
      }
    }
  }

  cancelTarget(targetID: string): void {
    for (const active of this.#activeJobs.values()) {
      if (
        active.operation !== "destroy" &&
        (active.targetID === targetID || active.poolID === targetID)
      ) {
        active.abort.abort();
      }
    }
  }

  cancelLease(leaseID: string): void {
    for (const active of this.#activeJobs.values()) {
      if (active.leaseID === leaseID) {
        active.abort.abort();
      }
    }
  }

  invalidateStatus(targetID?: string): void {
    if (targetID === undefined) this.#statusCache.clear();
    else this.#statusCache.delete(targetID);
  }

  #requestOptions(): TargetBrokerRequestOptions {
    return {
      heartbeatMs: this.#options.heartbeatMs,
      maxJobsPerLease: this.#options.maxJobsPerLease,
      defaultSyncMaxBytes: this.#options.defaultSyncMaxBytes,
      statusCache: this.#statusCache,
      statusConcurrency: this.#options.statusConcurrency,
      statusProbeTimeoutMs: this.#options.statusProbeTimeoutMs,
      onError: this.#options.onError,
    };
  }

  async open(profile: TargetBrokerProfile): Promise<TargetBrokerLease> {
    if (this.#closed) throw new Error("Compute target broker is stopping");
    const leaseID = crypto.randomUUID();
    const token = generateBrokerToken();
    const caller: TargetBrokerCaller = {
      leaseID,
      scope: profile.scope,
      token,
    };
    const shutdown = new AbortController();

    if (profile.directory) {
      const directory = profile.directory;
      const socketName = targetSocketName();
      const finalSocketPath = join(directory.path, socketName);
      await directory.validate();
      const dirStat = await Deno.lstat(directory.path);

      let stageDir: string | undefined;
      if (profile.stagingDir) {
        try {
          const st = await Deno.lstat(profile.stagingDir);
          if (st.isDirectory && !st.isSymlink && st.dev === dirStat.dev) {
            stageDir = await Deno.makeTempDir({
              dir: profile.stagingDir,
              prefix: ".s-",
            });
            await Deno.chmod(stageDir, 0o700);
          }
        } catch {
          stageDir = undefined;
        }
      }

      const bindPath = stageDir ? join(stageDir, socketName) : finalSocketPath;
      let server: Deno.HttpServer<Deno.UnixAddr> | undefined;
      let removeSocket: (() => Promise<void>) | undefined;
      let removeBroker: (() => Promise<void>) | undefined;

      try {
        server = Deno.serve(
          {
            transport: "unix",
            path: bindPath,
            signal: shutdown.signal,
            onListen() {},
          },
          (request) =>
            answerTargetBrokerRequest(
              request,
              caller,
              this.feature,
              this.#activeJobs,
              this.#requestOptions(),
            ),
        );
        if (stageDir) {
          // Chmod strictly inside host-private staging directory, then atomically rename(2).
          await Deno.chmod(bindPath, 0o600);
          await directory.validate();
          await Deno.rename(bindPath, finalSocketPath);
        }
        removeSocket = await captureOwnedSocket(
          finalSocketPath,
          directory.validate,
        );
        removeBroker = await writeBrokerMetadata(
          directory,
          {
            v: 1,
            transport: "unix",
            path: socketName,
            token,
          },
          stageDir,
        );
      } catch (error) {
        shutdown.abort();
        if (server) await server.finished.catch(() => {});
        await removeBroker?.().catch(() => {});
        await removeSocket?.().catch(() => {});
        throw error;
      } finally {
        if (stageDir) {
          await Deno.remove(stageDir, { recursive: true }).catch(() => {});
        }
      }

      let closed: Promise<void> | undefined;
      const stop = async () => {
        this.cancelLease(leaseID);
        shutdown.abort();
        await server!.finished;
        await removeBroker?.();
        await removeSocket?.();
      };
      const lease: TargetBrokerLease = {
        leaseID,
        socketPath: finalSocketPath,
        brokerPath: directory.brokerPath,
        token,
        close: () => {
          this.#leases.delete(lease);
          return closed ??= stop();
        },
      };
      if (this.#closed) {
        await lease.close();
        throw new Error("Compute target broker is stopping");
      }
      this.#leases.add(lease);
      return lease;
    }

    if (!profile.socketPath) {
      throw new Error(
        "TargetBroker.open requires either directory or socketPath",
      );
    }
    const { socketPath } = profile;
    await removeSocketIfPresent(socketPath);
    const server = Deno.serve(
      {
        transport: "unix",
        path: socketPath,
        signal: shutdown.signal,
        onListen() {},
      },
      (request) =>
        answerTargetBrokerRequest(
          request,
          caller,
          this.feature,
          this.#activeJobs,
          this.#requestOptions(),
        ),
    );
    let closed: Promise<void> | undefined;
    const stop = async () => {
      this.cancelLease(leaseID);
      shutdown.abort();
      await server.finished;
      await removeSocketIfPresent(socketPath);
    };
    const lease: TargetBrokerLease = {
      leaseID,
      socketPath,
      token,
      close: () => {
        this.#leases.delete(lease);
        return closed ??= stop();
      },
    };
    if (this.#closed) {
      await lease.close();
      throw new Error("Compute target broker is stopping");
    }
    this.#leases.add(lease);
    return lease;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#removeHooks();
    this.#statusCache.clear();
    for (const active of this.#activeJobs.values()) active.abort.abort();
    this.#activeJobs.clear();
    const leases = [...this.#leases];
    this.#leases.clear();
    await Promise.all(leases.map((lease) => lease.close()));
  }
}
