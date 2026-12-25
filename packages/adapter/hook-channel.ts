// SPDX-License-Identifier: LGPL-3.0-only
// Internal to the start scope; not re-exported by mod.ts.
import { AdapterError } from "./errors.ts";
import type {
  AdapterHookHost,
  HookDecision,
  HookInvocation,
  HookPolicy,
} from "./hooks.ts";

/** Timers take no longer delay than this; a longer one would fire at once. */
const longestDelayMs = 2 ** 31 - 1;

/** A hook without an answer; the harness was not touched. */
function unanswered(
  category: AdapterError["category"],
  code: string,
  message: string,
  cause?: unknown,
): AdapterError {
  return new AdapterError({
    category,
    code,
    message,
    effect: "none",
    retry: "never",
  }, { cause });
}

export function closedChannel(cause?: unknown): AdapterError {
  return unanswered(
    "aborted",
    "hook-channel-closed",
    "The start this hook belongs to has ended",
    cause,
  );
}

/**
 * Asks the host once. Whatever the host does, this settles as soon as the
 * caller cancels, the channel closes or the policy's time is over; an answer
 * that comes later is dropped, and the host's signal tells it to give up.
 */
export async function invokeHook(
  host: AdapterHookHost,
  invocation: HookInvocation,
  policy: HookPolicy,
  caller: AbortSignal,
  channel: AbortSignal,
): Promise<HookDecision> {
  const lifetime = new AbortController();
  const ended = Promise.withResolvers<never>();
  function end(error: AdapterError) {
    lifetime.abort(error);
    ended.reject(error);
  }
  const close = () => end(closedChannel(channel.reason));
  const cancel = () =>
    end(unanswered(
      "aborted",
      "hook-cancelled",
      `The adapter stopped waiting for ${invocation.hook}`,
      caller.reason,
    ));
  const expire = () =>
    end(unanswered(
      "unavailable",
      "hook-timeout",
      `${invocation.hook} was not answered within ${policy.timeoutMs} ms`,
    ));
  // A late rejection of `ended` has nobody left to tell.
  ended.promise.catch(() => {});
  if (channel.aborted) close();
  else if (caller.aborted) cancel();
  lifetime.signal.throwIfAborted();
  channel.addEventListener("abort", close, { once: true });
  caller.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(expire, Math.min(policy.timeoutMs, longestDelayMs));
  async function ask() {
    return await host.invoke(invocation, policy, lifetime.signal);
  }
  try {
    return await Promise.race([ask(), ended.promise]);
  } catch (cause) {
    lifetime.signal.throwIfAborted();
    throw unanswered(
      "internal",
      "hook-host-failed",
      `OTK could not answer ${invocation.hook}`,
      cause,
    );
  } finally {
    clearTimeout(timer);
    channel.removeEventListener("abort", close);
    caller.removeEventListener("abort", cancel);
  }
}
