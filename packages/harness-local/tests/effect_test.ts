// SPDX-License-Identifier: LGPL-3.0-only
import { type EffectFailure, effectFence } from "../mod.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

class Failure extends Error {
  constructor(readonly init: EffectFailure, options?: ErrorOptions) {
    super(init.message, options);
  }
}
const withEffect = effectFence(Failure);
const signal = new AbortController().signal;
const passes = { signal, beforeEffect: () => Promise.resolve() };

async function failure(action: () => Promise<unknown>): Promise<Failure> {
  try {
    await action();
  } catch (error) {
    if (error instanceof Failure) return error;
    throw error;
  }
  throw new Error("Expected rejection");
}

Deno.test("effect fence distinguishes rejected admission from lost confirmation", async () => {
  let mutations = 0;
  const mutate = () => {
    mutations++;
    return Promise.reject(new Error("Confirmation lost"));
  };
  for (
    const call of [
      { signal, beforeEffect: () => Promise.reject(new Error("Denied")) },
      { ...passes, signal: AbortSignal.abort() },
    ]
  ) {
    const none = await failure(() => withEffect(call, mutate));
    expect(
      none.init.effect === "none" && none.init.retry === "safe" &&
        mutations === 0,
      "Fence did not stop the mutation",
    );
  }
  const uncertain = await failure(() => withEffect(passes, mutate));
  expect(
    uncertain.init.effect === "uncertain" &&
      uncertain.init.retry === "reconcile-first" && Number(mutations) === 1,
    "Post-effect error was not uncertain",
  );
});

Deno.test("effect fence keeps the adapter's own error and returns the result", async () => {
  const known = new Failure({
    category: "unavailable",
    effect: "none",
    retry: "safe",
    code: "known",
    message: "Rejected natively",
  });
  expect(
    await failure(() => withEffect(passes, () => Promise.reject(known))) ===
      known,
    "The adapter's own error was replaced",
  );
  expect(
    await withEffect(passes, () => Promise.resolve(7)) === 7,
    "The result was lost",
  );
});
