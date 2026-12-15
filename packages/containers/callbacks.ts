// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CallbackHandle,
  CallbacksCapability,
  ProviderAttemptHandle,
  ProvidersCapability,
} from "@otk/protocol";
import { callbackDestination } from "./tcp-routes.ts";

export function relayProviders(
  inner: ProvidersCapability,
  callbacks: CallbacksCapability,
): ProvidersCapability {
  const wrap = (
    attempt: ProviderAttemptHandle,
  ): ProviderAttemptHandle => {
    if (attempt.info.kind !== "oauth") return attempt;
    let handle: CallbackHandle;
    try {
      const destination = callbackDestination(attempt.info.url);
      if (!destination) return attempt;
      attempt.signal.throwIfAborted();
      handle = callbacks.open(destination);
    } catch (error) {
      void attempt.cancel().catch(() => {});
      throw error;
    }
    const close = () => {
      clearTimeout(timer);
      attempt.signal.removeEventListener("abort", close);
      callbacks.close(handle);
    };
    const timer = setTimeout(
      close,
      Math.max(0, Math.min(2_147_483_647, attempt.info.expires - Date.now())),
    );
    attempt.signal.addEventListener("abort", close, { once: true });
    return {
      ...attempt,
      async status(signal) {
        try {
          const status = await attempt.status(signal);
          if (status !== "pending") close();
          return status;
        } catch (error) {
          if (!signal?.aborted) close();
          throw error;
        }
      },
      async complete(code, operation) {
        try {
          await attempt.complete(code, operation);
        } finally {
          close();
        }
      },
      async cancel(operation) {
        close();
        await attempt.cancel(operation);
      },
    };
  };
  return {
    list: inner.list.bind(inner),
    signIn: inner.signIn?.bind(inner),
    observe: inner.observe.bind(inner),
    account: inner.account.bind(inner),
    readAgentModels: inner.readAgentModels?.bind(inner),
    async start(input, operation) {
      const attempt = await inner.start(input, operation);
      return attempt ? wrap(attempt) : null;
    },
  };
}
