// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterHookHost,
  HookDecision,
  HookInvocation,
} from "@otk/adapter";
import { bounded } from "./resources.ts";

/** A question to OTK's hooks that the test answers itself. */
export interface HookQuestion {
  readonly invocation: HookInvocation;
  /** Aborted once nobody waits for the answer any more. */
  readonly signal: AbortSignal;
  answer(decision: HookDecision): void;
}

/** Records all questions; those not named in `held` pass at once. */
export function recordingHooks(...held: readonly string[]) {
  const questions: HookQuestion[] = [];
  const waiting = new Set<() => void>();
  const host: AdapterHookHost = {
    invoke(invocation, _policy, signal) {
      const { promise, resolve } = Promise.withResolvers<HookDecision>();
      questions.push({ invocation, signal, answer: resolve });
      if (!held.includes(invocation.hook)) resolve({ action: "pass" });
      for (const notify of waiting) notify();
      return promise;
    },
  };
  return {
    host,
    questions,
    named: (hook: string) =>
      questions.filter(({ invocation }) => invocation.hook === hook),
    /** The question with this number (from 0) of one hook. */
    async question(hook: string, index = 0): Promise<HookQuestion> {
      const { promise, resolve } = Promise.withResolvers<HookQuestion>();
      const notify = () => {
        const found =
          questions.filter(({ invocation }) => invocation.hook === hook)[index];
        if (found) resolve(found);
      };
      waiting.add(notify);
      notify();
      try {
        return await bounded(`${hook} question ${index}`, promise, 12000);
      } finally {
        waiting.delete(notify);
      }
    },
  };
}
