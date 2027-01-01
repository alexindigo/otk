// SPDX-License-Identifier: LGPL-3.0-only

/** The part of an adapter call that guards its first native mutation. */
export interface EffectCall {
  readonly signal: AbortSignal;
  beforeEffect(): Promise<void>;
}

/** What is known about a call that failed at its fence or after it. */
export interface EffectFailure {
  readonly category: "aborted" | "unavailable";
  readonly effect: "none" | "uncertain";
  readonly retry: "safe" | "reconcile-first";
  readonly code: string;
  readonly message: string;
}

export type WithEffect = <T>(
  call: EffectCall,
  mutate: () => Promise<T>,
) => Promise<T>;

/**
 * Runs a native mutation behind the call's fence. A failure up to the fence
 * had no effect; one after it is uncertain unless the mutation itself threw
 * the adapter's own error, which says what happened.
 */
export function effectFence(
  AdapterFailure: new (init: EffectFailure, options: ErrorOptions) => Error,
): WithEffect {
  return async function withEffect<T>(
    call: EffectCall,
    mutate: () => Promise<T>,
  ): Promise<T> {
    try {
      call.signal.throwIfAborted();
      await call.beforeEffect();
      call.signal.throwIfAborted();
    } catch (cause) {
      throw new AdapterFailure({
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
      if (cause instanceof AdapterFailure) throw cause;
      throw new AdapterFailure({
        category: "unavailable",
        effect: "uncertain",
        retry: "reconcile-first",
        code: "effect-unconfirmed",
        message: "Native mutation could not be confirmed",
      }, { cause });
    }
  };
}
