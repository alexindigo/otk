// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { randomID } from "@otk/protocol";
import {
  canonicalRequest,
  checkClientFrameSize,
  createRequestMetadata,
} from "@otk/protocol";
import type {
  ClientFrame,
  FailureFacts,
  RequestEvent,
  RequestMetadataRegistry,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@otk/protocol";
import {
  type ClientIntent,
  IntentGroups,
  type Operation,
  type RequestOptions,
  RequestTracker,
} from "./requests.ts";
import { RequestFailure } from "./failures.ts";
import type { Feedback, FeedbackOwner } from "./failures.ts";
import {
  createRequestFeedback,
  isQuestionResponse,
  requestFeedback,
} from "./failure-features.ts";
import type { RequestLifetimes } from "./request-lifetime.ts";

export interface QuestionResponse {
  state: "sending" | "confirmed" | "failed";
  answers?: readonly string[][];
  feedback?: Feedback;
  canResend?: boolean;
}
/** Optional object properties are absent on JSON wire; invalid array values remain strict. */
function wireParams(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    value.forEach((item, index) => {
      out[index] = wireParams(item, seen);
    });
    out.length = value.length;
    return out;
  }
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) return value;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      Object.defineProperty(out, key, {
        value: wireParams(item, seen),
        enumerable: true,
      });
    }
  }
  return out;
}
/** Typed facade only. A socket close or elapsed interval never settles work. */
export class Rpc {
  readonly requests: RequestTracker;
  readonly intents: IntentGroups = new IntentGroups(() => this.intent());
  readonly metadata: RequestMetadataRegistry = createRequestMetadata();
  #feedback = new Map<string, FeedbackOwner>();
  /** Native request identity -> its one admitted settlement on this connection. */
  #settlements = new Map<
    string,
    {
      method: string;
      canonical: string;
      operation: Operation<unknown>;
      peek(): Operation<unknown> | undefined;
      canRetry(): boolean;
      readonly target: FailureFacts["target"];
    }
  >();
  /** Only an installed target sink with this exact diagnostic owns presentation. */
  ownsFailure(cause: unknown): boolean {
    return cause instanceof RequestFailure &&
      [...this.#feedback.values()].some((sink) =>
        sink.current()?.diagnosticID === cause.failure.diagnosticID
      );
  }
  feedback(owner: string): FeedbackOwner {
    let feedback = this.#feedback.get(owner);
    if (!feedback) {
      feedback = createRequestFeedback(this.requests, owner, this.metadata);
      this.#feedback.set(owner, feedback);
    }
    return feedback;
  }
  /** The native question and its exact RPC give one read-only presentation. */
  questionResponse(
    id: string,
    lifetimes?: RequestLifetimes,
  ): QuestionResponse | undefined {
    const record = this.#settlements.get(JSON.stringify(["input", id]));
    if (!record || !isQuestionResponse(record.method)) return;
    const native = lifetimes?.get("question", id)?.state;
    const state = record.peek()?.state;
    if (!state) return;
    if (state.phase === "released" || native === "retired") return;
    if (
      state.phase === "succeeded" || native === "settled-locally" ||
      native === "settled-remotely"
    ) {
      return { state: "confirmed" };
    }
    return {
      state: state.phase === "failed" ? "failed" : "sending",
      answers:
        (parseJson(record.canonical) as { answers?: string[][] }).answers,
      feedback: requestFeedback(state, this.metadata, this.requests),
      canResend: state.error?.retry === "new-intent",
    };
  }
  constructor(
    readonly send: (frame: ClientFrame) => void,
    requests?: RequestTracker,
  ) {
    const metadata = createRequestMetadata();
    this.requests = requests ??
      new RequestTracker({
        send,
        kind: (method) => metadata.get(method)?.kind ?? "mutation",
      });
  }
  intent(): ClientIntent {
    return this.requests.intent();
  }
  start<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    options: RequestOptions = {},
  ): Operation<RpcResult<M>> {
    const fields = params && typeof params === "object"
      ? params as Record<string, unknown>
      : {};
    const owner = options.owner ??
      (typeof fields.sessionID === "string"
        ? fields.sessionID
        : typeof fields.directory === "string"
        ? fields.directory
        : undefined);
    options = {
      ...options,
      owner,
      origin: options.intent?.origin ?? options.origin ?? "api",
    };
    const clearFailure = () => {
      if (owner && this.metadata.get(method)?.kind === "mutation") {
        this.requests.forgetFailures(owner, method);
        // Secondary work cannot spend the originating action's outcome.
        if (this.metadata.get(method)?.presentation === undefined) {
          this.#feedback.get(owner)?.clear();
        }
      }
    };
    const intent = options.intent ?? this.intent();
    let captured: RpcParams<M>, canonical: string;
    try {
      canonical = canonicalRequest(wireParams(params));
      captured = parseJson(canonical) as RpcParams<M>;
    } catch (cause) {
      const failure = new RequestFailure({
        code: "request.params",
        retry: "new-intent",
        diagnosticID: randomID(),
        facts: this.requests.failureFacts(method, params, options),
      });
      failure.cause = cause;
      throw failure;
    }
    try {
      checkClientFrameSize(
        JSON.stringify({
          t: "request",
          ref: {
            ...intent,
            window: randomID(),
            id: randomID(),
          },
          method,
          params: captured,
        }),
      );
    } catch (cause) {
      const failure = new RequestFailure({
        code: "request.payload-too-large",
        retry: "new-intent",
        diagnosticID: randomID(),
        facts: this.requests.failureFacts(method, params, options),
      });
      failure.cause = cause;
      throw failure;
    }
    const settles = this.metadata.get(method)?.settles;
    const capturedFields = captured && typeof captured === "object"
      ? captured as Record<string, unknown>
      : {};
    const subject = settles && typeof capturedFields.requestID === "string"
      ? JSON.stringify([settles, capturedFields.requestID])
      : undefined;
    if (subject === undefined) {
      clearFailure();
      return this.requests.start(method, captured, { ...options, intent });
    }
    // Any caller, view lifetime or remount joins the request's one settlement.
    const prior = this.#settlements.get(subject);
    if (prior && !prior.canRetry()) {
      if (prior.method === method && prior.canonical === canonical) {
        return prior.operation as Operation<RpcResult<M>>;
      }
      const facts = this.requests.failureFacts(method, captured, options);
      const admitted = prior.target;
      if (admitted?.sessionID || admitted?.directory) {
        facts.target = { ...admitted };
      }
      throw new RequestFailure({
        code: "request.conflict",
        retry: "none",
        diagnosticID: randomID(),
        facts: {
          ...facts,
          reason: "A different response was already sent for this request",
          recovery: "This one was not sent",
        },
      });
    }
    const target = this.requests.failureFacts(method, captured, options).target;
    const start = () =>
      this.requests.start(method, captured, {
        ...options,
        intent,
      });
    let initialized: Operation<RpcResult<M>> | undefined;
    let initializing = false, linked = false, stop = () => {};
    const tracker = this.requests;
    const registered = () =>
      this.requests.operations().find((operation) =>
        operation.state.ref.clientID === intent.clientID &&
        operation.state.ref.key === intent.key &&
        operation.state.method === method
      ) as Operation<RpcResult<M>> | undefined;
    const retire = () => {
      const phase = initialized?.state.phase;
      if (phase === "succeeded") return stop();
      if (phase !== "failed" && phase !== "released") return;
      stop();
      if (phase === "failed" && isQuestionResponse(method)) return;
      if (this.#settlements.get(subject) === record) {
        this.#settlements.delete(subject);
      }
    };
    const adopt = (
      operation: Operation<RpcResult<M>>,
    ): Operation<RpcResult<M>> => {
      initialized ??= operation;
      if (!linked) {
        linked = true;
        stop = initialized.subscribe(retire);
        retire();
      }
      return initialized;
    };
    const record = {
      method,
      canonical,
      // Initial tracker publication is synchronous, before start() returns.
      // Readers may borrow that registered operation without starting it.
      peek: () => initialized ?? (initializing ? registered() : undefined),
      canRetry: () =>
        !initializing && isQuestionResponse(method) &&
        initialized?.state.phase === "failed" &&
        initialized.state.error?.retry === "new-intent",
      get target() {
        return initialized?.state.facts?.target ?? target;
      },
      get operation(): Operation<RpcResult<M>> {
        if (initialized) return initialized;
        // A terminal callback may have retired the tracker's canonical input.
        // Join its registered Operation, never recapture that terminal request.
        if (initializing) {
          const operation = registered();
          if (operation) return adopt(operation);
        }
        initializing = true;
        const observe = tracker.subscribe(() => {
          const operation = registered();
          if (operation) adopt(operation);
        });
        try {
          return adopt(start());
        } finally {
          initializing = false;
          observe();
        }
      },
    };
    this.#settlements.set(subject, record);
    try {
      clearFailure();
      return record.operation;
    } catch (cause) {
      if (!initialized && this.#settlements.get(subject) === record) {
        this.#settlements.delete(subject);
      }
      throw cause;
    }
  }
  call<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    signalOrOptions?: AbortSignal | RequestOptions,
  ): Promise<RpcResult<M>> {
    try {
      return this.start(
        method,
        params,
        signalOrOptions instanceof AbortSignal
          ? { signal: signalOrOptions }
          : signalOrOptions,
      ).result;
    } catch (cause) {
      return Promise.reject(cause);
    }
  }
  receive(frame: ServerFrame | RequestEvent): void {
    if (
      frame.t === "request.accepted" || frame.t === "request.progress" ||
      frame.t === "request.result" || frame.t === "request.rejected"
    ) this.requests.receive(frame);
  }
  close(): void {
    this.requests.disconnect();
  }
}
