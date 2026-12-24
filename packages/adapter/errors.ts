// SPDX-License-Identifier: LGPL-3.0-only
import type { OpenString } from "./facts.ts";
import type { OperationID } from "./ids.ts";

export type AdapterErrorCategory = OpenString<
  | "auth"
  | "quota"
  | "rate-limit"
  | "network"
  | "invalid"
  | "not-found"
  | "busy"
  | "conflict"
  | "gone"
  | "unsupported"
  | "unavailable"
  | "aborted"
  | "internal"
>;

export interface AdapterErrorInit {
  readonly category: AdapterErrorCategory;
  readonly effect: "none" | "uncertain" | "applied";
  readonly retry: "safe" | "reconcile-first" | "never";
  readonly code: string;
  readonly message: string;
  readonly retryAfterMs?: number;
}

export class AdapterError extends Error implements AdapterErrorInit {
  override readonly name = "AdapterError";
  readonly category: AdapterErrorCategory;
  readonly effect: AdapterErrorInit["effect"];
  readonly retry: AdapterErrorInit["retry"];
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(init: AdapterErrorInit, options?: ErrorOptions) {
    super(init.message, options);
    this.category = init.category;
    this.effect = init.effect;
    this.retry = init.retry;
    this.code = init.code;
    this.retryAfterMs = init.retryAfterMs;
  }
}

export interface ReadCall {
  readonly startToken: string;
  readonly signal: AbortSignal;
}

export interface AdapterCall extends ReadCall {
  readonly operationID: OperationID;
  /** Await once before the first native mutation. A failed fence has no effect. */
  beforeEffect(): Promise<void>;
}

export async function withAdapterEffect<T>(
  call: AdapterCall,
  mutate: () => Promise<T>,
): Promise<T> {
  try {
    call.signal.throwIfAborted();
    await call.beforeEffect();
    call.signal.throwIfAborted();
  } catch (cause) {
    throw new AdapterError({
      category: "aborted",
      effect: "none",
      retry: "safe",
      code: "effect-fence",
      message: "Call stopped before admission",
    }, { cause });
  }
  try {
    return await mutate();
  } catch (cause) {
    if (cause instanceof AdapterError) throw cause;
    throw new AdapterError({
      category: "unavailable",
      effect: "uncertain",
      retry: "reconcile-first",
      code: "effect-unconfirmed",
      message: "Native mutation could not be confirmed",
    }, { cause });
  }
}
