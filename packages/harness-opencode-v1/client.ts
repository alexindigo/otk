// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { OpencodeV1Config } from "./config.ts";
import type {
  Call,
  ContractFailure,
  Operation,
  PublicFailureFact,
} from "@otk/contract";
import {
  errorMessage,
  type FailureFacts,
  NativeError,
  NativeOperationFailure,
  publicFailureReason,
} from "./native-failures.ts";
import { finiteResponse } from "./finite-response.ts";
import {
  NativeReadiness,
  type NativeReadLane,
  type WaitForNativeRead,
} from "./readiness.ts";
import { requestFailureFacts } from "./request-failure.ts";

/** Native writes borrow the host's cancellation, progress, and checkpoints. */
export interface NativeOperation {
  readonly signal: AbortSignal;
  readonly key?: { key: string; origin?: Operation["origin"] };
  progress(value: { phase: "running"; code: "prompt-attempted" }): void;
  beforeEffect(): Promise<void>;
  beforePrompt?(): Promise<void>;
  checkpoint(
    kind: string,
    receipt: {
      kind: "session-boundary";
      value: { sessionID: string; messageID: string | null };
    },
  ): Promise<void>;
  wait?<T>(readiness: Promise<T>): Promise<T>;
}

export function refuseAction(code: string, reason: string): never {
  throw new NativeOperationFailure("rejected", code, undefined, { reason });
}

export function unknownAction(code: string): never {
  throw new NativeOperationFailure("unknown", code, undefined);
}

export function imageTooLarge(): never {
  throw new NativeOperationFailure("rejected", "image-too-large", undefined);
}

/** Stop an oversized native image response before collecting its JSON. */
function boundImageResponse(response: Response, limit: number): Response {
  if (!response.body) return response;
  let bytes = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        if ((bytes += chunk.length) > limit) imageTooLarge();
        output.enqueue(chunk);
      },
    }),
  );
  return new Response(bounded, {
    status: response.status,
    headers: response.headers,
  });
}

/** Only trusted operation callbacks may supply an already classified failure. */
async function awaitOperation<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (
      !error || typeof error !== "object" || !("outcome" in error) ||
      !("code" in error) || typeof error.code !== "string" ||
      !("text" in error) || typeof error.text !== "string" ||
      error instanceof NativeOperationFailure
    ) throw error;
    const { outcome, code, text } = error;
    const facts = "facts" in error && error.facts &&
        typeof error.facts === "object"
      ? error.facts
      : undefined;
    throw new NativeOperationFailure(
      outcome === "rejected" || outcome === "unavailable" ? outcome : "unknown",
      code,
      undefined,
      {
        reason: publicFailureReason(text),
        ...(facts && "status" in facts && typeof facts.status === "number"
          ? { status: facts.status }
          : {}),
        ...(facts && "recovery" in facts && typeof facts.recovery === "string"
          ? { recovery: publicFailureReason(facts.recovery) }
          : {}),
        ...(outcome === "rejected" && code === "session" && facts &&
            "sessionAbsent" in facts && facts.sessionAbsent === true
          ? { sessionAbsent: true }
          : {}),
      },
    );
  }
}

export function promptEffect(
  operation?: NativeOperation,
): NativeOperation | undefined {
  if (!operation) return;
  return {
    ...operation,
    async beforeEffect() {
      await awaitOperation(operation.beforeEffect());
      await awaitOperation(operation.beforePrompt?.() ?? Promise.resolve());
      operation.progress({ phase: "running", code: "prompt-attempted" });
    },
  };
}

function effectFailure(error: unknown, dispatched: boolean): ContractFailure {
  const known = error instanceof NativeOperationFailure ||
    error instanceof NativeError;
  const absent = isSessionNotFound(error);
  const outcome = error instanceof NativeOperationFailure
    ? error.outcome === "unavailable" && dispatched ? "unknown" : error.outcome
    : dispatched
    ? "unknown"
    : absent || known && ["params", "unsupported"].includes(error.code)
    ? "rejected"
    : "unavailable";
  return {
    code: known ? error.code : `native.${outcome}`,
    outcome,
    ...(error instanceof NativeOperationFailure &&
      { diagnosticID: error.diagnosticID }),
    text: known
      ? error.facts?.reason ?? error.message
      : "The native action could not be completed.",
    ...(known && error.facts || absent && outcome === "rejected"
      ? {
        facts: {
          ...(known && error.facts),
          ...(absent && outcome === "rejected" && { sessionAbsent: true }),
        },
      }
      : {}),
  };
}

export async function callAction<T>(
  call: Call,
  invoke: (operation: NativeOperation) => Promise<T>,
): Promise<T> {
  const { signal, operation } = call;
  signal.throwIfAborted();
  let dispatched = false;
  try {
    return await invoke({
      signal,
      key: operation && { key: operation.intent, origin: operation.origin },
      async beforeEffect() {
        await awaitOperation(operation?.beforeEffect() ?? Promise.resolve());
        signal.throwIfAborted();
        dispatched = true;
      },
      async checkpoint(kind, receipt) {
        await operation?.checkpoint({ kind, data: receipt.value });
      },
      progress(value) {
        operation?.progress({ text: value.code });
      },
      wait<T>(until: Promise<T>) {
        return operation?.wait({ until }) ?? until;
      },
    });
  } catch (error) {
    if (!dispatched) signal.throwIfAborted();
    throw effectFailure(error, dispatched);
  }
}

export interface NativeRequestOptions {
  lane: NativeReadLane;
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  signal?: AbortSignal;
  classification?: "read" | "effect" | "stream";
  operation?: Pick<NativeOperation, "signal" | "beforeEffect" | "wait">;
  maxResponseBytes?: number;
}
export class NativeRequestFailure extends NativeOperationFailure {
  readonly failure: PublicFailureFact;
  constructor(
    outcome: "unknown" | "unavailable" | "rejected",
    readonly original: unknown,
    code: string,
  ) {
    const facts = original instanceof HttpFailure ? original.facts : undefined;
    const absent = outcome === "rejected" && original instanceof HttpFailure &&
      original.status === 404 && original.detail.missing === "session";
    super(
      outcome,
      code,
      original,
      absent ? { ...facts, sessionAbsent: true } : facts,
    );
    this.failure = {
      code,
      retry: outcome === "unknown"
        ? "none"
        : outcome === "unavailable"
        ? "same-intent"
        : "new-intent",
      diagnosticID: this.diagnosticID,
      facts,
    };
  }
}

/** A missing message or an unavailable connection proves no session absence. */
export function isSessionNotFound(error: unknown): boolean {
  return error instanceof NativeOperationFailure &&
    error.outcome === "rejected" && error.facts?.sessionAbsent === true;
}

function classifyNative(
  cause: unknown,
  classification: NativeRequestOptions["classification"],
): NativeOperationFailure {
  if (cause instanceof NativeOperationFailure) return cause;
  if (
    cause instanceof HttpFailure &&
    (cause.status >= 400 && cause.status < 500 ||
      [
        "ConfigInvalidError",
        "ConfigJsonError",
        "ProviderModelNotFoundError",
        "ProviderAuthError",
      ].includes(cause.detail.kind ?? ""))
  ) {
    const code = cause.detail.kind === "SessionBusyError"
      ? "session.busy"
      : cause.status === 404
      ? "resource.missing"
      : "native.rejected";
    return new NativeRequestFailure("rejected", cause, code);
  }
  return classification === "effect"
    ? new NativeRequestFailure("unknown", cause, "native.unknown")
    : new NativeRequestFailure("unavailable", cause, "native.unavailable");
}
// Native diagnostics name opaque resources; display copy never interpolates them.
const nativeMessages = new Map<string, string>([
  ["SessionBusyError", "The session is working. Try again when it finishes."],
  ["MessageNotFoundError", "That message is no longer in the session."],
  ["SessionNotFoundError", "That session is no longer available."],
  ["PermissionNotFoundError", "That permission request is no longer pending."],
  ["QuestionNotFoundError", "That question is no longer pending."],
  ["PtyNotFoundError", "That terminal is no longer available."],
  ["ProjectNotFoundError", "That project is no longer available."],
  ["ProviderNotFoundError", "That provider is no longer available."],
  ["ModelNotFoundError", "That model is no longer available."],
  ["McpServerNotFoundError", "That MCP server is no longer available."],
]);
/** Which native resource a not-found names, from its kind and native text.
 * The message and part paths are tested first: they also contain a session. */
export function missingResource(
  kind: string | undefined,
  reason: string,
): "message" | "part" | "session" | "other" | undefined {
  if (kind === "SessionNotFoundError") return "session";
  if (kind === "MessageNotFoundError") return "message";
  if (kind !== "NotFoundError") {
    return kind?.endsWith("NotFoundError") ? "other" : undefined;
  }
  if (
    /^Message not found\b|^Resource not found: .*[/\\]message[/\\]/i.test(
      reason,
    )
  ) return "message";
  if (
    /^Part not found\b|^Resource not found: .*[/\\]part[/\\]/i.test(reason)
  ) return "part";
  if (
    /^Session not found\b|^Resource not found: .*[/\\]session[/\\]/i.test(
      reason,
    )
  ) return "session";
  return "other";
}
function displayMessage(
  kind: string | undefined,
  reason: string,
  fallback: string,
  identities: string[],
): string {
  const mapped = nativeMessages.get(kind || "");
  if (mapped) return mapped;
  if (kind === "NotFoundError") {
    const missing = missingResource(kind, reason);
    if (missing === "message") {
      return nativeMessages.get("MessageNotFoundError")!;
    }
    if (missing === "part") {
      return "That message part is no longer in the session.";
    }
    if (missing === "session") {
      return nativeMessages.get("SessionNotFoundError")!;
    }
    return "The requested item is no longer available.";
  }
  // Characterized native Identifier prefixes, including identities absent from
  // the envelope. Unknown kinds still cannot leak them through fallback copy.
  void identities;
  return fallback;
}
export class HttpFailure extends NativeError {
  constructor(
    readonly status: number,
    readonly detail: {
      message: string;
      kind?: string;
      ref?: string;
      /** Native named this session as not existing. */
      missing?: "session";
    },
    original?: unknown,
    publicReason?: string,
    facts?: FailureFacts,
  ) {
    super(
      `harness_${status}`,
      detail.message.slice(0, 1024),
      facts ?? {
        reason: publicFailureReason(publicReason ?? detail.message),
        status,
      },
    );
    this.cause = original;
  }
}
/** A streaming body prevents Fetch from replaying an effect after a lost reply. */
function singleUseEffectBody(
  json: string | undefined,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (json !== undefined) {
        controller.enqueue(new TextEncoder().encode(json));
      }
      controller.close();
    },
  });
}

export class Client {
  readonly readiness: NativeReadiness;
  failureFacts(
    raw: unknown,
    status?: number,
  ): FailureFacts {
    const authorization = this.cfg.password
      ? `Basic ${btoa(`${this.cfg.username}:${this.cfg.password}`)}`
      : "";
    return requestFailureFacts(raw, status, [
      this.cfg.password,
      authorization,
      authorization.replace(/^\S+\s+/, ""),
    ]);
  }
  constructor(
    readonly cfg: OpencodeV1Config["harness"],
    readonly fetcher: typeof fetch = fetch,
    readonly wait: WaitForNativeRead = (
      readiness,
    ) => readiness,
    readonly admission?: (
      signal: AbortSignal,
      lane: NativeReadLane,
    ) => Promise<() => void>,
  ) {
    this.readiness = new NativeReadiness(wait, admission);
  }
  url(
    path: string,
    query: Record<string, string | number | undefined> = {},
  ): URL {
    const url = new URL(this.cfg.url.replace(/\/$/, "") + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }
  async request(
    path: string,
    options: NativeRequestOptions,
  ): Promise<Response> {
    const classification = options.classification ??
      (["GET", "HEAD"].includes(options.method ?? "GET") ? "read" : "effect");
    if (
      classification === "read" &&
      (!Number.isSafeInteger(this.cfg.requestms) || this.cfg.requestms! <= 0)
    ) throw new TypeError("Native read policy is required");
    const signal = options.operation
      ? options.signal
        ? AbortSignal.any([options.signal, options.operation.signal])
        : options.operation.signal
      : options.signal;
    try {
      return await this.#request(path, {
        ...options,
        signal,
        classification,
      });
    } catch (cause) {
      throw classifyNative(cause, classification);
    }
  }
  async #request(
    path: string,
    options: NativeRequestOptions,
  ): Promise<Response> {
    const headers = new Headers();
    if (this.cfg.password) {
      headers.set(
        "Authorization",
        `Basic ${btoa(`${this.cfg.username}:${this.cfg.password}`)}`,
      );
    }
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    const read = async () => {
      // A native deadline begins at I/O admission, not while waiting for permission.
      let signal = options.signal;
      if (options.classification === "read") {
        const deadline = AbortSignal.timeout(this.cfg.requestms);
        signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      }
      signal?.throwIfAborted();
      if (options.classification === "effect") {
        await awaitOperation(
          options.operation?.beforeEffect() ?? Promise.resolve(),
        );
      }
      const method = options.method || "GET";
      const json = options.body === undefined
        ? undefined
        : JSON.stringify(options.body);
      const body = options.classification === "effect" &&
          !["GET", "HEAD"].includes(method.toUpperCase())
        ? singleUseEffectBody(json)
        : json;
      return this.fetcher(this.url(path, options.query), {
        method,
        headers,
        body,
        signal,
      }).then((value) =>
        options.classification !== "stream"
          ? finiteResponse(
            options.maxResponseBytes === undefined
              ? value
              : boundImageResponse(value, options.maxResponseBytes),
          )
          : value
      );
    };
    const exchange = options.classification === "stream"
      ? this.wait(read())
      : this.readiness.run(
        options.signal ?? new AbortController().signal,
        read,
        options.lane,
        options.classification === "read",
      );
    const response =
      await (options.operation?.wait
        ? options.operation.wait(exchange)
        : exchange);
    if (!response.ok) {
      const text = await this.wait(response.text());
      const fallback = `Request failed (HTTP ${response.status}).`;
      let message = text.trim() || fallback;
      let publicReason: string | undefined;
      let kind: string | undefined, ref: string | undefined;
      let native: unknown;
      const identities: string[] = [];
      try {
        const value: unknown = parseJson(text);
        native = value;
        message = fallback;
        if (typeof value === "string" && value.trim()) {
          message = errorMessage(value);
        }
        if (value && typeof value === "object") {
          if ("_tag" in value && typeof value._tag === "string") {
            kind = value._tag;
          } else if ("name" in value && typeof value.name === "string") {
            kind = value.name;
          }
          const data = "data" in value ? value.data : undefined;
          for (const envelope of [value, data]) {
            if (!envelope || typeof envelope !== "object") continue;
            for (const [key, id] of Object.entries(envelope)) {
              if (
                /(?:ID$|^id$|^ref$)/.test(key) && typeof id === "string" && id
              ) {
                identities.push(id);
              }
            }
          }
          if (
            data && typeof data === "object" && "message" in data &&
            typeof data.message === "string" && data.message.trim()
          ) {
            message = errorMessage(data);
            publicReason = message;
          } else if (
            "message" in value && typeof value.message === "string" &&
            value.message.trim()
          ) {
            message = errorMessage(value);
            publicReason = message;
          }
          if (
            data && typeof data === "object" && "ref" in data &&
            typeof data.ref === "string"
          ) ref = data.ref;
          else if ("ref" in value && typeof value.ref === "string") {
            ref = value.ref;
          }
        }
      } catch { /* Non-JSON errors retain the existing HTTP text. */ }
      throw new HttpFailure(
        response.status,
        {
          message: displayMessage(kind, message, fallback, identities),
          ...(kind ? { kind } : {}),
          ...(missingResource(kind, message) === "session"
            ? { missing: "session" as const }
            : {}),
          ...(ref ? { ref } : {}),
        },
        text,
        publicReason === undefined
          ? undefined
          : publicFailureReason(publicReason, [
            this.cfg.password,
            headers.get("Authorization") ?? "",
            (headers.get("Authorization") ?? "").replace(/^\S+\s+/, ""),
          ]),
        native === undefined
          ? undefined
          : this.failureFacts(native, response.status),
      );
    }
    return response;
  }
  async json<T>(
    path: string,
    options: Parameters<Client["request"]>[1],
  ): Promise<T> {
    try {
      const response = await this.request(path, options);
      return response.status === 204
        ? undefined as T
        : await this.wait(response.json());
    } catch (cause) {
      throw classifyNative(
        cause,
        options.classification ??
          (["GET", "HEAD"].includes(options.method ?? "GET")
            ? "read"
            : "effect"),
      );
    }
  }
}
