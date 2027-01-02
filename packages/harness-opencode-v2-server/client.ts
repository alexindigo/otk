// SPDX-License-Identifier: LGPL-3.0-only
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import type { Call, ContractFailure } from "@otk/contract";
import type { ApprovalOptionFact } from "@otk/contract";
import {
  type FailureFacts,
  isAuthHttpStatus,
  V2FailureCause as FailureCause,
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import { type ActionOperation, awaitOperation } from "./native-operation.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DiscoveredService } from "./discovery.ts";
import { serviceHeaders } from "./discovery.ts";
import { requestFailureFacts } from "./request-failure.ts";
import {
  NativeReadiness,
  type NativeReadLane,
  type WaitForNativeRead,
} from "./native-readiness.ts";

/** The native dispatch owner only needs cancellation, a fence and I/O waits. */
interface NativeEffect {
  signal: AbortSignal;
  beforeEffect(): Promise<void>;
  wait?<T>(value: Promise<T>): Promise<T>;
}

export function nativeEffect(call: Call): NativeEffect {
  const { operation, signal } = call;
  return {
    signal,
    beforeEffect: function beforeEffect() {
      return operation
        ? awaitOperation(operation.beforeEffect())
        : Promise.resolve();
    },
    wait: function wait<T>(until: Promise<T>) {
      return operation ? awaitOperation(operation.wait({ until })) : until;
    },
  };
}

export type { ActionOperation } from "./native-operation.ts";

export function refuse(code: string, text: string): never {
  throw new OperationFailure("rejected", code, undefined, { reason: text });
}

const disconnected = { reason: "The native connection changed." };

function contractFailure(
  error: unknown,
  dispatched: boolean,
  text: string,
): ContractFailure {
  const known = error instanceof OperationFailure ||
    error instanceof HarnessError;
  const facts = known ? error.facts : undefined;
  const outcome = error instanceof OperationFailure
    ? error.outcome === "unavailable" && dispatched ? "unknown" : error.outcome
    : dispatched
    ? "unknown"
    : error instanceof V2MissingSession || error instanceof HarnessError &&
        ["params", "unsupported"].includes(error.code)
    ? "rejected"
    : "unavailable";
  return {
    outcome,
    code: known ? error.code : `native.${outcome}`,
    text: facts?.reason ?? text,
    ...(error instanceof OperationFailure
      ? { diagnosticID: error.diagnosticID }
      : {}),
    ...(error instanceof V2MissingSession && outcome === "rejected"
      ? { facts: { ...facts, sessionAbsent: true } }
      : facts
      ? { facts: { ...facts } }
      : {}),
  };
}

/** Never let a post-dispatch read failure masquerade as a retryable effect. */
export async function callAction<T>(
  call: Call,
  run: (operation: ActionOperation) => Promise<T>,
): Promise<T> {
  const { signal, operation } = call;
  const effect = nativeEffect(call);
  let dispatched = false;
  signal.throwIfAborted();
  try {
    return await run({
      ...effect,
      key: operation && {
        key: operation.intent,
        ...(operation.origin ? { origin: operation.origin } : {}),
      },
      async beforeEffect() {
        await effect.beforeEffect();
        signal.throwIfAborted();
        dispatched = true;
      },
      async checkpoint(kind, receipt) {
        if (operation) {
          await awaitOperation(
            operation.checkpoint({ kind, data: receipt.value }),
          );
        }
      },
      progress(value) {
        operation?.progress({ text: value.code });
      },
      handoffTiming(stage, ms) {
        operation?.progress({ text: `prompt-handoff:${stage}:${ms}` });
      },
      async promptSnapshot(session) {
        if (operation) {
          await awaitOperation(
            operation.checkpoint({ kind: "prompt-preflight", data: session }),
          );
        }
      },
    });
  } catch (error) {
    if (!dispatched) signal.throwIfAborted();
    throw contractFailure(
      error,
      dispatched,
      "The native action could not be completed.",
    );
  }
}

export async function callRead<T>(
  { signal }: Call,
  read: (signal: AbortSignal) => Promise<T>,
  text = "The native read could not be completed.",
): Promise<T> {
  signal.throwIfAborted();
  try {
    const result = await read(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw contractFailure(error, false, text);
  }
}

export const permissionOptions = Object.freeze(
  [
    Object.freeze({ id: "once", label: "Allow once", kind: "allow_once" }),
    Object.freeze({
      id: "always",
      label: "Always allow",
      kind: "allow_always",
    }),
    Object.freeze({ id: "reject", label: "Reject", kind: "reject_once" }),
  ] as const satisfies readonly ApprovalOptionFact[],
);

export function permissionDecision(optionId: string) {
  const option = permissionOptions.find((value) => value.id === optionId);
  if (!option) throw new HarnessError("params", "Invalid permission option");
  return option.id;
}

export class V2MissingSession extends HarnessError {
  constructor(facts?: FailureFacts) {
    super(
      "session",
      "That session is no longer available.",
      {
        ...(facts ??
          { reason: "That session is no longer available.", status: 404 }),
        sessionAbsent: true,
      },
      "rejected",
    );
  }
}
export class V2HttpFailure extends FailureCause {
  constructor(
    readonly status: number,
    readonly detail: { message: string; kind?: string; ref?: string },
    readonly _tag?: string,
    cause?: unknown,
    facts?: FailureFacts,
  ) {
    super(detail.message, facts ?? { reason: detail.message, status }, cause);
  }
}
/** One endpoint generation. Re-discovery replaces this owner, never the service. */
export class V2Client {
  readonly readiness: NativeReadiness;
  failureFacts(raw: unknown, status?: number): FailureFacts {
    return requestFailureFacts(raw, status, [
      ...(this.service.endpoint.auth?.type === "basic"
        ? [this.service.endpoint.auth.password]
        : []),
      ...Object.values(serviceHeaders(this.service.endpoint)).flatMap(
        (value) => [value, value.replace(/^\S+\s+/, "")],
      ),
    ]);
  }
  readonly #api: OpenCodeClient;
  readonly #reads = new AsyncLocalStorage<
    {
      signal: AbortSignal;
      failure?: V2HttpFailure;
      bound?: (response: Response) => Response;
    }
  >();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #tails = new Map<string, Promise<unknown>>();
  /** One same-session sequence, including its prepared inputs and terminal read. */
  sequence<T>(
    sessionID: string,
    run: () => Promise<T>,
    operation?: NativeEffect,
  ): Promise<T> {
    const prior = this.#tails.get(sessionID) ?? Promise.resolve();
    const task = this.#own((async () => {
      const ready = prior.catch(() => {});
      await (operation?.wait ? operation.wait(ready) : ready);
      this.#checkConnection();
      operation?.signal.throwIfAborted();
      return await run();
    })());
    this.#tails.set(sessionID, task);
    void task.finally(() => {
      if (this.#tails.get(sessionID) === task) this.#tails.delete(sessionID);
    }).catch(() => {});
    return task;
  }
  /** Wait for already admitted mutations without making the read their successor. */
  async observeAfterEffects<T>(
    sessionID: string,
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const current = AbortSignal.any([
      this.signal,
      signal,
      AbortSignal.timeout(this.requestms),
    ]);
    current.throwIfAborted();
    const prior = this.#tails.get(sessionID);
    if (prior) {
      const ready = Promise.withResolvers<void>();
      const abort = () => ready.reject(current.reason);
      current.addEventListener("abort", abort, { once: true });
      const settled = () => ready.resolve();
      void prior.then(settled, settled);
      try {
        await this.wait(ready.promise);
      } finally {
        current.removeEventListener("abort", abort);
      }
    }
    current.throwIfAborted();
    const value = await read(current);
    current.throwIfAborted();
    return value;
  }
  #own<T>(pending: Promise<T>): Promise<T> {
    this.#pending.add(pending);
    void pending.then(
      () => this.#pending.delete(pending),
      () => this.#pending.delete(pending),
    );
    return pending;
  }
  async join(): Promise<void> {
    await Promise.allSettled([...this.#pending]);
  }
  readonly #effects = new AsyncLocalStorage<{
    operation?: NativeEffect;
    signal?: AbortSignal;
    dispatched: boolean;
    observation?: boolean;
    observationStatus?: number;
    failure?: V2HttpFailure;
  }>();
  #wakeUnsupported = false;
  /** The stream aborts this generation first, then joins its actual SDK I/O. */
  async idle(): Promise<void> {
    await this.join();
  }
  constructor(
    readonly service: DiscoveredService,
    readonly requestms: number,
    readonly signal: AbortSignal,
    readonly fetcher: typeof fetch = fetch,
    readonly admission?: (
      signal: AbortSignal,
      lane: NativeReadLane,
    ) => Promise<() => void>,
    readonly wait: WaitForNativeRead = (
      value,
    ) => value,
    readonly lifetime: AbortSignal = signal,
  ) {
    this.readiness = new NativeReadiness(wait, admission);
    this.#api = OpenCode.make({
      baseUrl: service.endpoint.url,
      headers: serviceHeaders(service.endpoint),
      fetch: async (input, init) => {
        const effect = this.#effects.getStore();
        signal.throwIfAborted();
        effect?.signal?.throwIfAborted();
        effect?.operation?.signal.throwIfAborted();
        if (effect && !effect.observation) {
          await effect.operation?.beforeEffect();
          signal.throwIfAborted();
          effect.signal?.throwIfAborted();
          effect.operation?.signal.throwIfAborted();
          effect.dispatched = true;
        }
        const raw = await fetcher(input, {
          ...init,
          signal: AbortSignal.any([
            signal,
            ...(this.#reads.getStore() ? [this.#reads.getStore()!.signal] : []),
            ...(init?.signal ? [init.signal] : []),
            ...(effect
              ? [
                ...(effect.operation ? [effect.operation.signal] : []),
                ...(effect.signal ? [effect.signal] : []),
              ]
              : [AbortSignal.timeout(requestms)]),
          ]),
        });
        const response = this.#reads.getStore()?.bound?.(raw) ?? raw;
        if (!response.ok && effect?.observation) {
          effect.observationStatus = response.status;
        }
        if (!response.ok && (!effect || !effect.observation)) {
          let body: Record<string, unknown> = {};
          try {
            const value = await response.clone().json();
            if (value && typeof value === "object" && !Array.isArray(value)) {
              body = value;
            }
          } catch { /* Non-JSON rejection still retains its HTTP status. */ }
          const data = body.data && typeof body.data === "object"
            ? body.data as Record<string, unknown>
            : body;
          const facts = this.failureFacts(body, response.status);
          const failure = new V2HttpFailure(
            response.status,
            {
              message: facts.reason!,
              ...(typeof body.name === "string" ? { kind: body.name } : {}),
              ...(typeof data.ref === "string" ? { ref: data.ref } : {}),
            },
            typeof body._tag === "string" ? body._tag : undefined,
            body,
            facts,
          );
          if (effect) effect.failure = failure;
          const read = this.#reads.getStore();
          if (read) read.failure = failure;
          if (isAuthHttpStatus(response.status)) {
            await response.body?.cancel();
            throw new HarnessError(
              "authentication",
              response.status === 401
                ? "Opencode authentication failed (401)."
                : "Opencode authentication forbidden (403).",
              facts,
            );
          }
        }
        return response;
      },
    });
  }
  #generationLost(): boolean {
    return this.signal.aborted && !this.lifetime.aborted;
  }
  #checkConnection(): void {
    this.lifetime.throwIfAborted();
    if (this.#generationLost()) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        this.signal.reason,
        disconnected,
      );
    }
    this.signal.throwIfAborted();
  }
  /** Classified dispatch has lifecycle cancellation, never a mutation deadline. */
  effect<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    operation?: NativeEffect,
  ): Promise<T>;
  effect<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    operation: NativeEffect | undefined,
    settled: readonly string[],
  ): Promise<T | undefined>;
  async effect<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    operation?: NativeEffect,
    settled: readonly string[] = [],
  ): Promise<T | undefined> {
    return await this.#runEffect(run, operation, settled);
  }
  /** Best-effort post-admission effect bounded by a finite deadline. */
  async boundedEffect<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    timeoutMs: number,
    operation?: NativeEffect,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new DOMException("Effect timed out", "TimeoutError"),
        ),
      timeoutMs,
    );
    try {
      return (await this.#runEffect(run, operation, [], deadline.signal)) as T;
    } finally {
      clearTimeout(timer);
    }
  }
  async #runEffect<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    operation: NativeEffect | undefined,
    settled: readonly string[],
    deadline?: AbortSignal,
  ): Promise<T | undefined> {
    this.#checkConnection();
    deadline?.throwIfAborted();
    operation?.signal.throwIfAborted();
    const context: {
      operation?: NativeEffect;
      signal?: AbortSignal;
      dispatched: boolean;
      failure?: V2HttpFailure;
    } = {
      operation,
      ...(deadline ? { signal: deadline } : {}),
      dispatched: false,
    };
    try {
      const exchange = this.#own(
        this.#effects.run(context, () => run(this.#api)),
      );
      const result =
        await (operation?.wait ? operation.wait(exchange) : exchange);
      this.signal.throwIfAborted();
      deadline?.throwIfAborted();
      operation?.signal.throwIfAborted();
      return result;
    } catch (cause) {
      // A generation owns reads and effects, but only the effect boundary knows
      // whether delivery was attempted. Never turn its lost result into a safe
      // retry merely because a concurrent read reports the connection outage.
      if (this.#generationLost()) {
        throw new OperationFailure(
          context.dispatched ? "unknown" : "unavailable",
          context.dispatched ? "native.unknown" : "native.unavailable",
          cause,
          context.dispatched ? undefined : disconnected,
        );
      }
      const sdkError = taggedFailure(cause);
      const tag = sdkError?._tag;
      const settledTag = settledEffectTag(sdkError, context.failure);
      if (settledTag && settled.includes(settledTag)) return undefined;
      const known = nativeFailure(cause);
      if (known instanceof OperationFailure) throw known;
      if (
        known instanceof HarnessError ||
        context.failure && context.failure.status >= 400 &&
          context.failure.status < 500 ||
        context.failure &&
          [
            "ConfigInvalidError",
            "ConfigJsonError",
            "ProviderModelNotFoundError",
            "ProviderAuthError",
          ].includes(
            context.failure.detail.kind ?? context.failure._tag ?? "",
          ) ||
        tag &&
          /(?:Invalid|NotFound|Busy|Unauthorized|Validation|Denied|Conflict|AttachmentError)/
            .test(tag)
      ) {
        throw new OperationFailure(
          "rejected",
          tag === "SessionBusyError" ? "session.busy" : "native.rejected",
          context.failure ?? cause,
          context.failure?.facts ?? known?.facts ?? this.failureFacts(sdkError),
        );
      }
      if (!context.dispatched) throw cause;
      throw new OperationFailure(
        "unknown",
        "native.unknown",
        context.failure ?? cause,
      );
    }
  }
  /** Native wait is a read-only POST; it must outlive finite-read deadlines. */
  async waitBoundaryIdle(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#checkConnection();
    signal?.throwIfAborted();
    try {
      await this.#own(this.#effects.run(
        { dispatched: false, observation: true },
        () => this.#api.experimental.session.wait({ sessionID }, { signal }),
      ));
    } catch (cause) {
      if (this.#generationLost()) {
        throw new OperationFailure(
          "unavailable",
          "native.unavailable",
          cause,
          disconnected,
        );
      }
      throw cause;
    }
    this.#checkConnection();
    signal?.throwIfAborted();
  }
  async settled(
    sessionID: string,
    operation?: NativeEffect,
  ): Promise<void> {
    const context: {
      operation?: NativeEffect;
      dispatched: boolean;
      observation: boolean;
      observationStatus?: number;
    } = { operation, dispatched: false, observation: true };
    const exchange = this.#own(this.#effects.run(
      context,
      () => this.#api.experimental.session.wait({ sessionID }),
    ));
    try {
      await (operation?.wait ? operation.wait(exchange) : exchange);
    } catch (cause) {
      // An admitted mutation whose terminal cannot be observed stays uncertain.
      throw new OperationFailure(
        "unknown",
        "native.unknown",
        cause,
        context.observationStatus !== undefined
          ? { status: context.observationStatus }
          : undefined,
      );
    }
  }
  /** Optional upstream wake endpoint (`POST /api/session/:id/wake`), fenced
   * within this endpoint generation and cached unsupported per generation. */
  async postOptionalSessionWake(
    sessionID: string,
    operation?: NativeEffect,
  ): Promise<"woken" | "unsupported"> {
    if (this.#wakeUnsupported) return "unsupported";
    this.#checkConnection();
    operation?.signal.throwIfAborted();
    let dispatched = false;
    const url = `${this.service.endpoint.url.replace(/\/+$/, "")}/api/session/${
      encodeURIComponent(sessionID)
    }/wake`;
    const run = async (): Promise<"woken" | "unsupported"> => {
      await operation?.beforeEffect();
      this.#checkConnection();
      operation?.signal.throwIfAborted();
      dispatched = true;
      const response = await this.fetcher(url, {
        method: "POST",
        headers: serviceHeaders(this.service.endpoint),
        signal: AbortSignal.any([
          this.signal,
          ...(operation
            ? [operation.signal]
            : [AbortSignal.timeout(this.requestms)]),
        ]),
      });
      if (response.ok) {
        await response.body?.cancel();
        return "woken";
      }
      let body: Record<string, unknown> = {};
      try {
        const value = await response.json();
        if (value && typeof value === "object" && !Array.isArray(value)) {
          body = value;
        }
      } catch { /* Non-JSON rejection still retains its HTTP status. */ }
      const tag = typeof body._tag === "string"
        ? body._tag
        : typeof body.name === "string"
        ? body.name
        : undefined;
      const facts = this.failureFacts(body, response.status);
      if (isAuthHttpStatus(response.status)) {
        throw new HarnessError(
          "authentication",
          response.status === 401
            ? "Opencode authentication failed (401)."
            : "Opencode authentication forbidden (403).",
          facts,
        );
      }
      if (tag === "SessionNotFoundError") {
        throw new V2MissingSession(facts);
      }
      if (isWakeRouteUnsupported(response.status, tag)) {
        this.#wakeUnsupported = true;
        return "unsupported";
      }
      const data = body.data && typeof body.data === "object"
        ? body.data as Record<string, unknown>
        : body;
      const failure = new V2HttpFailure(
        response.status,
        {
          message: facts.reason!,
          ...(typeof body.name === "string" ? { kind: body.name } : {}),
          ...(typeof data.ref === "string" ? { ref: data.ref } : {}),
        },
        typeof body._tag === "string" ? body._tag : undefined,
        body,
        facts,
      );
      if (response.status >= 400 && response.status < 500) {
        throw new OperationFailure(
          "rejected",
          "native.rejected",
          failure,
          facts,
        );
      }
      throw new OperationFailure("unknown", "native.unknown", failure, facts);
    };
    try {
      const exchange = this.#own(run());
      const value =
        await (operation?.wait ? operation.wait(exchange) : exchange);
      this.signal.throwIfAborted();
      operation?.signal.throwIfAborted();
      return value;
    } catch (cause) {
      if (this.#generationLost()) {
        throw new OperationFailure(
          dispatched ? "unknown" : "unavailable",
          dispatched ? "native.unknown" : "native.unavailable",
          cause,
          dispatched ? undefined : disconnected,
        );
      }
      const known = nativeFailure(cause);
      if (known) throw known;
      if (!dispatched) throw cause;
      throw new OperationFailure("unknown", "native.unknown", cause);
    }
  }
  /** All finite native reads share cancellation and certainty at this boundary. */
  async read<T>(
    run: (api: OpenCodeClient) => Promise<T>,
    signal: AbortSignal | undefined,
    lane: NativeReadLane,
    bound?: (response: Response) => Response,
  ): Promise<T> {
    this.#checkConnection();
    signal?.throwIfAborted();
    const context: {
      signal: AbortSignal;
      failure?: V2HttpFailure;
      bound?: (response: Response) => Response;
    } = {
      signal: signal ?? this.signal,
      bound,
    };
    try {
      const value = await this.#own(this.readiness.run(
        AbortSignal.any([this.signal, ...(signal ? [signal] : [])]),
        // A read issued by an effect fence is not part of that effect's POST.
        () =>
          this.#effects.exit(() =>
            this.#reads.run(context, () => run(this.#api))
          ),
        lane,
      ));
      this.#checkConnection();
      signal?.throwIfAborted();
      return value;
    } catch (cause) {
      this.#checkConnection();
      signal?.throwIfAborted();
      const known = nativeFailure(cause);
      if (known) throw known;
      const sdkError = taggedFailure(cause);
      const tag = sdkError?._tag;
      if (tag === "SessionNotFoundError") {
        throw new V2MissingSession(context.failure?.facts);
      }
      if (tag === "UnauthorizedError" || tag === "ForbiddenError") {
        const status = tag === "UnauthorizedError" ? 401 : 403;
        const message = status === 401
          ? "Opencode authentication failed (401)."
          : "Opencode authentication forbidden (403).";
        throw new HarnessError(
          "authentication",
          message,
          context.failure?.facts ?? { status, reason: message },
        );
      }
      if (
        tag === "InvalidRequestError" || tag === "InvalidCursorError" ||
        [
          "ConfigInvalidError",
          "ConfigJsonError",
          "ProviderModelNotFoundError",
          "ProviderAuthError",
        ].includes(tag ?? context.failure?.detail.kind ?? "")
      ) {
        throw new OperationFailure(
          "rejected",
          "native.rejected",
          context.failure ?? cause,
          context.failure?.facts ?? this.failureFacts(sdkError),
        );
      }
      // Transport, timeout, incompatible bodies and unknown errors cannot prove
      // absence or input rejection. In particular, never return an empty read.
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        context.failure ?? cause,
        context.failure?.facts ?? {
          reason: "The native read could not be completed.",
        },
      );
    }
  }
}
export function settledEffectTag(
  sdkError: { _tag?: string } | undefined,
  failure: { _tag?: string } | undefined,
): string | undefined {
  return sdkError?._tag ?? failure?._tag;
}

export function errorTag(cause: unknown): string | undefined {
  return taggedFailure(cause)?._tag;
}

export function isWakeRouteUnsupported(
  status: number,
  tag?: string,
): boolean {
  return (status === 404 || status === 405 || status === 501) &&
    tag !== "SessionNotFoundError";
}

export function isUnsupportedWaitError(error: unknown): boolean {
  let unsupportedStatus = false;
  for (const cause of causes(error, 6)) {
    const value = cause as {
      status?: number;
      _tag?: string;
      name?: string;
      detail?: { kind?: string };
      data?: { name?: string };
      facts?: FailureFacts;
      response?: { status?: number };
    };
    const tags = [value._tag, value.detail?.kind, value.data?.name, value.name];
    if (tags.includes("SessionNotFoundError") || value.facts?.sessionAbsent) {
      return false;
    }
    const status = value.status ?? value.facts?.status ??
      value.response?.status;
    if (status === 404 || status === 405 || status === 501) {
      unsupportedStatus = true;
    }
  }
  return unsupportedStatus;
}

/** Missing locations may be reported directly or wrapped by the read boundary. */
export function isLocationNotFoundError(error: unknown): boolean {
  let tagged = false;
  let missingLocationReason = false;
  let otherTag = false;
  for (const cause of causes(error, 4)) {
    const value = cause as {
      status?: number;
      _tag?: string;
      name?: string;
      detail?: { kind?: string };
      data?: { name?: string };
      facts?: FailureFacts;
    };
    const status = value.status ?? value.facts?.status;
    if (status !== undefined && status !== 404) return false;
    const tags = [value._tag, value.detail?.kind, value.data?.name];
    if (
      tags.includes("SessionNotFoundError") ||
      value.name === "SessionNotFoundError" || value.facts?.sessionAbsent
    ) return false;
    tagged ||= tags.includes("LocationNotFoundError") ||
      value.name === "LocationNotFoundError";
    otherTag ||= tags.some((tag) => tag !== undefined);
    const reason = value.facts?.reason;
    missingLocationReason ||= status === 404 && typeof reason === "string" &&
      reason.startsWith("Location not found:");
  }
  return tagged || !otherTag && missingLocationReason;
}

/** Retry a location-scoped read once using the native instance's own default. */
export async function readWithLocationFallback<T>(
  run: (location?: { directory: string }) => Promise<T>,
  directory: string | undefined,
): Promise<T> {
  if (directory === undefined) return await run();
  try {
    return await run({ directory });
  } catch (error) {
    if (!isLocationNotFoundError(error)) throw error;
  }
  return await run();
}

function taggedFailure(cause: unknown): { _tag: string } | undefined {
  for (const value of causes(cause)) {
    if ("_tag" in value && typeof value._tag === "string") {
      return value as { _tag: string };
    }
  }
}
function nativeFailure(
  cause: unknown,
): OperationFailure | HarnessError | undefined {
  for (const value of causes(cause)) {
    if (value instanceof OperationFailure || value instanceof HarnessError) {
      return value;
    }
  }
}
function* causes(cause: unknown, limit = Infinity): Generator<object> {
  const seen = new Set<object>();
  while (
    cause && typeof cause === "object" && seen.size < limit && !seen.has(cause)
  ) {
    seen.add(cause);
    yield cause;
    cause = Reflect.get(cause, "cause");
  }
}
export type { OpenCodeClient } from "@opencode/client";
