// SPDX-License-Identifier: LGPL-3.0-only
import { isProgressCode, randomID } from "@otk/protocol";
import type {
  ClientRequestPolicy,
  IntentIdentity,
  RequestControl,
  RequestEvent,
} from "@otk/protocol";
import { RequestTracker } from "./requests.ts";
import type { Operation, RequestOptions } from "./requests.ts";
import type { RequestTrackerOptions } from "./requests.ts";

/** Check the serving HTTP endpoint, without waiting for its body. */
export function serverReachable(
  base: URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  return serverHealthResponse(base, fetcher, signal).then((r) => !!r?.ok);
}

function serverHealthResponse(
  base: URL,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Response | undefined> {
  const timeout = AbortSignal.timeout(5000);
  return fetcher(new URL("health", base), {
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => undefined);
}

export type ServerHealth =
  | { kind: "unreachable" }
  | { kind: "reachable"; identity?: { build: string; protocol: number } };

export interface HttpRequestsOptions {
  base: URL;
  fetcher?: typeof fetch;
  clientID?: string;
  policy?: Pick<ClientRequestPolicy, "httpms" | "retrybase" | "retrymax">;
  diagnostic?: (cause: unknown) => void;
  tracker?: RequestTracker;
  kind?: RequestTrackerOptions["kind"];
}
/** Classified transport facts only; response bodies and fetch exceptions are not copy. */
export class HttpReadFailure extends Error {
  readonly reason: string;
  constructor(
    readonly status?: number,
    readonly kind: "unavailable" | "invalid" | "timeout" | "receipt-reset" =
      "unavailable",
    readonly retryAfter?: number,
    detail?: string,
  ) {
    const reason = kind === "receipt-reset"
      ? "OTK reset the sign-in check's receipt before returning a result"
      : kind === "timeout"
      ? "the transport reported a timeout"
      : kind === "invalid"
      ? `${detail ?? "Invalid OTK request-event data"} (HTTP ${status})`
      : status === undefined
      ? "the browser could not obtain an OTK reply"
      : `OTK is temporarily unavailable (HTTP ${status})`;
    super(reason);
    this.reason = reason;
  }
}
/** Only locally authored validation reasons may cross into public failure copy. */
class RequestDataFailure extends Error {}
/** HTTP readiness/proxy failures are not request events. Never parse their bodies. */
async function checkAvailability(response: Response): Promise<void> {
  if (response.status < 500 && ![408, 425, 429].includes(response.status)) {
    return;
  }
  const header = response.headers.get("Retry-After");
  let retryAfter: number | undefined;
  if (header !== null) {
    const value = /^\d+$/.test(header.trim())
      ? Number(header) * 1000
      : Date.parse(header) - Date.now();
    if (Number.isFinite(value)) retryAfter = Math.max(0, value);
  }
  await response.body?.cancel().catch(() => {});
  throw new HttpReadFailure(response.status, "unavailable", retryAfter);
}
function parseEvent(
  line: string,
  ref: import("@otk/protocol").RequestRef,
): RequestEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new RequestDataFailure("OTK returned malformed request-event JSON");
  }
  return eventFrom(value, ref);
}
interface Delivery {
  secret: string;
  ref: IntentIdentity;
  path: string;
  input: unknown;
  get: boolean;
  accepted: boolean;
  after: number;
  controller: AbortController;
  work?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
  attempt: number;
  stopped: boolean;
  again?: boolean;
  failure?(cause: unknown): void;
}
/** HTTP/event admission is untrusted until its status, reference and shape agree. */
function eventFrom(
  value: unknown,
  ref: import("@otk/protocol").RequestRef,
): RequestEvent {
  if (!value || typeof value !== "object") {
    throw new RequestDataFailure("Invalid OTK request event");
  }
  const event = value as RequestEvent;
  if (
    !event.ref || event.ref.key !== ref.key ||
    event.ref.clientID !== ref.clientID || event.ref.window !== ref.window ||
    typeof event.ref.id !== "string"
  ) throw new RequestDataFailure("Invalid OTK request reference");
  const failure = (value: unknown) => {
    const error = value as import("@otk/protocol").PublicFailure | undefined;
    return error && typeof error.code === "string" &&
      typeof error.diagnosticID === "string" &&
      ["same-intent", "new-intent", "none"].includes(error.retry);
  };
  if (event.t === "request.rejected" && failure(event.error)) return event;
  if (!("seq" in event) || !Number.isSafeInteger(event.seq) || event.seq < 0) {
    throw new RequestDataFailure("Invalid OTK request sequence");
  }
  if (
    event.t === "request.accepted" && Number.isFinite(event.acceptedAt) &&
    Number.isFinite(event.retentionUntil) && typeof event.replayed === "boolean"
  ) return event;
  if (
    event.t === "request.progress" && event.progress &&
    ["queued", "running", "waiting", "reconciling"].includes(
      event.progress.phase,
    ) &&
    isProgressCode(event.progress.code)
  ) return event;
  if (
    event.t === "request.result" && event.outcome &&
    (event.outcome.ok === true && "result" in event.outcome ||
      event.outcome.ok === false && failure(event.outcome.error))
  ) return event;
  throw new RequestDataFailure("Invalid OTK request event");
}
/** HTTP event transport over the same tracker as WS; no completion deadline. */
export class HttpRequests {
  readonly tracker: RequestTracker;
  #deliveries = new Map<string, Delivery>();
  #policy?: HttpRequestsOptions["policy"];
  constructor(readonly options: HttpRequestsOptions) {
    this.#policy = options.policy;
    this.tracker = options.tracker ?? new RequestTracker({
      send: (control) => this.send(control),
      clientID: options.clientID,
      server: options.base.href,
      diagnostic: options.diagnostic,
      kind: options.kind,
    });
    if (!options.tracker) {
      this.tracker.connect({
        id: "bootstrap",
        expiresAt: Number.MAX_SAFE_INTEGER,
      }, 1);
    }
  }
  policy(value: NonNullable<HttpRequestsOptions["policy"]>): void {
    this.#policy = value;
  }
  async health(signal: AbortSignal, identify: boolean): Promise<ServerHealth> {
    const response = await serverHealthResponse(
      this.options.base,
      this.options.fetcher ?? fetch,
      signal,
    );
    if (!response?.ok) return { kind: "unreachable" };
    if (identify) {
      const value = await response.json().catch(() => undefined);
      if (
        value?.ok === true && typeof value.build === "string" && value.build &&
        Number.isSafeInteger(value.protocol) && value.protocol > 0
      ) {
        return {
          kind: "reachable",
          identity: { build: value.build, protocol: value.protocol },
        };
      }
    }
    return { kind: "reachable" };
  }
  /** Read-only bootstrap observation ends on a reported transport failure.
   * Mutations keep their existing receipt/recovery semantics and never use this. */
  async read<R>(path: string, options: RequestOptions = {}): Promise<R> {
    const operation = this.start<R>(path, undefined, options);
    const delivery = this.#deliveries.get(operation.state.ref.key)!;
    const failed = Promise.withResolvers<never>();
    delivery.failure = (cause) => {
      failed.reject(cause);
      operation.release();
    };
    const detach = operation.subscribe(() => {
      if (
        operation.state.phase === "waiting" &&
        operation.state.progress?.code === "input-required"
      ) {
        failed.reject(new HttpReadFailure(undefined, "receipt-reset"));
        operation.release();
      }
    });
    try {
      return await Promise.race([operation.result, failed.promise]);
    } finally {
      detach();
      operation.release();
      await delivery.work;
    }
  }
  start<R>(
    path: string,
    input?: unknown,
    options: RequestOptions = {},
  ): Operation<R> {
    const ref = {
      ...(options.intent ?? this.tracker.intent()),
      window: "bootstrap",
    };
    if (!this.#deliveries.has(ref.key)) {
      this.#deliveries.set(ref.key, {
        secret: Array.from(
          crypto.getRandomValues(new Uint8Array(32)),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join(""),
        ref,
        path,
        input,
        get: input === undefined,
        accepted: false,
        after: 0,
        controller: new AbortController(),
        attempt: 0,
        stopped: false,
      });
    }
    return this.tracker.capture(`bootstrap.${path}`, input ?? null, {
      ...options,
      intent: ref,
    }) as Operation<R>;
  }
  send(control: RequestControl): void {
    if (control.t === "request") this.#run(control.ref.key, control.ref.id);
    else if (control.t === "request.resume") {
      for (const { ref, after } of control.items) {
        const delivery = this.#deliveries.get(ref.key);
        if (delivery) {
          delivery.after = after;
        }
        this.#run(ref.key, ref.id);
      }
    } else {for (const value of control.refs) {
        const ref = "ref" in value ? value.ref : value;
        const delivery = this.#deliveries.get(ref.key);
        if (!delivery) continue;
        delivery.stopped = true;
        delivery.controller.abort();
        clearTimeout(delivery.retry);
        delivery.input = undefined;
        this.#deliveries.delete(ref.key);
      }}
  }
  #run(key: string, id: string): void {
    const delivery = this.#deliveries.get(key);
    if (!delivery || delivery.stopped) return;
    if (delivery.work) {
      delivery.again = true;
      return;
    }
    clearTimeout(delivery.retry);
    const fetcher = this.options.fetcher ?? fetch;
    const ref = { ...delivery.ref, id };
    let responseStatus: number | undefined;
    const run = async () => {
      let liveness: ReturnType<typeof setTimeout> | undefined;
      const observe = () => {
        clearTimeout(liveness);
        if (this.#policy) {
          liveness = setTimeout(
            () => this.tracker.connectionFor(ref.key, "reconnecting"),
            this.#policy.httpms,
          );
        }
      };
      observe();
      try {
        if (!delivery.accepted) {
          const headers = new Headers({ "X-OTK-Receipt": delivery.secret });
          if (delivery.get) headers.set("X-OTK-Request", JSON.stringify(ref));
          else headers.set("Content-Type", "application/json");
          // Once sent, a lost admission response is reconciled by receipt. Never
          // automatically submit credential/setup input again after uncertainty.
          delivery.accepted = true;
          const response = await fetcher(
            new URL(delivery.path, this.options.base),
            {
              method: delivery.get ? "GET" : "POST",
              credentials: "include",
              cache: "no-store",
              headers,
              body: delivery.get
                ? undefined
                : JSON.stringify({ ref, input: delivery.input }),
              signal: delivery.controller.signal,
            },
          );
          responseStatus = response.status;
          if (delivery.stopped) {
            await response.body?.cancel().catch(() => {});
            return;
          }
          await checkAvailability(response);
          const event = parseEvent(await response.text(), ref);
          if (
            event.t !== "request.rejected" &&
            (!response.ok || response.status !== 202 ||
              event.t !== "request.accepted")
          ) {
            throw new RequestDataFailure(
              `Invalid OTK admission (HTTP ${response.status})`,
            );
          }
          this.tracker.connectionFor(ref.key, "connected");
          this.tracker.receive(event);
          if (event.t !== "request.accepted") return;
          delivery.accepted = true;
          delivery.after = event.seq;
        }
        observe();
        responseStatus = undefined;
        const response = await fetcher(
          new URL("request-events", this.options.base),
          {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: {
              "Content-Type": "application/json",
              "X-OTK-Receipt": delivery.secret,
            },
            body: JSON.stringify({ ref, after: delivery.after }),
            signal: delivery.controller.signal,
          },
        );
        responseStatus = response.status;
        await checkAvailability(response);
        if (!response.ok) {
          const event = parseEvent(await response.text(), ref);
          if (event.t === "request.rejected") {
            this.tracker.receive(event);
            return;
          }
          throw new RequestDataFailure(
            "OTK did not return a request rejection",
          );
        }
        if (!response.body) {
          throw new Error("Request event transport unavailable");
        }
        const reader = response.body.pipeThrough(new TextDecoderStream())
          .getReader();
        let buffer = "";
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += chunk.value;
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline);
              buffer = buffer.slice(newline + 1);
              if (!line.trim()) continue;
              const event = parseEvent(line, ref);
              observe();
              this.tracker.connectionFor(ref.key, "connected");
              if ("seq" in event) delivery.after = event.seq;
              this.tracker.receive(event);
              if (
                event.t === "request.result" || event.t === "request.rejected"
              ) return;
            }
          }
          if (!delivery.stopped) {
            throw new Error("Request event transport ended before result");
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } finally {
        clearTimeout(liveness);
      }
    };
    delivery.work = Promise.resolve().then(run).catch((cause) => {
      if (delivery.stopped) return;
      this.options.diagnostic?.(cause);
      const failure = cause instanceof HttpReadFailure
        ? cause
        : new HttpReadFailure(
          responseStatus,
          cause instanceof RequestDataFailure
            ? "invalid"
            : cause instanceof DOMException && cause.name === "TimeoutError"
            ? "timeout"
            : "unavailable",
          undefined,
          cause instanceof RequestDataFailure ? cause.message : undefined,
        );
      if (delivery.failure) {
        delivery.failure(failure);
        return;
      }
      this.tracker.connectionFor(ref.key, "reconnecting");
      if (this.#policy) {
        const delay = Math.max(
          failure.retryAfter ?? 0,
          Math.min(
            this.#policy.retrymax,
            this.#policy.retrybase * 2 ** Math.min(delivery.attempt++, 30),
          ),
        );
        delivery.retry = setTimeout(
          () => this.#run(key, randomID()),
          delay,
        );
      }
    }).finally(() => {
      delivery.work = undefined;
      if (delivery.again && !delivery.stopped) {
        delivery.again = false;
        this.#run(key, randomID());
      }
    });
  }
  async stop(): Promise<void> {
    const work: Promise<void>[] = [];
    for (const delivery of this.#deliveries.values()) {
      delivery.stopped = true;
      delivery.controller.abort();
      clearTimeout(delivery.retry);
      if (delivery.work) work.push(delivery.work);
    }
    if (!this.options.tracker) this.tracker.stop();
    await Promise.all(work);
    this.#deliveries.clear();
  }
}
