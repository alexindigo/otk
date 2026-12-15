// SPDX-License-Identifier: LGPL-3.0-only
import type { BackgroundIndexCapability, Call } from "@otk/contract";

/** Reject live objects before they reach the isolate, without logging setup data. */
function checkData(value: unknown, seen: WeakSet<object>): void {
  if (
    value === null || value === undefined || typeof value === "string" ||
    typeof value === "number" || typeof value === "boolean" ||
    typeof value === "bigint"
  ) return;
  const invalid = "Reader setup must contain only plain data";
  if (typeof value !== "object") throw new TypeError(invalid);
  if (seen.has(value)) return;
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  if (
    Array.isArray(value)
      ? prototype !== Array.prototype
      : prototype !== null && prototype !== Object.prototype
  ) {
    throw new TypeError(invalid);
  }
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !("value" in field)) {
      throw new TypeError(invalid);
    }
    checkData(field.value, seen);
  }
}

/** The caller's generation owns the setup call, not just the worker it creates. */
export async function prepareReaderSetup(
  capability: BackgroundIndexCapability,
  call: Call,
): Promise<unknown> {
  call.signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  function abort() {
    cancelled.reject(call.signal.reason);
  }
  call.signal.addEventListener("abort", abort, { once: true });
  try {
    const { setup } = await Promise.race([
      capability.setup({}, call),
      cancelled.promise,
    ]);
    call.signal.throwIfAborted();
    checkData(setup, new WeakSet());
    return structuredClone(setup);
  } finally {
    call.signal.removeEventListener("abort", abort);
  }
}
