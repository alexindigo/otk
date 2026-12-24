// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterInstance } from "./adapter.ts";
import type { SessionCapabilities } from "./capabilities.ts";

/** Every method a start reports as available must exist on the instance. */
export function undeclaredCapabilities(
  instance: AdapterInstance,
  capabilities: SessionCapabilities,
): string[] {
  const groups = instance as unknown as Record<
    string,
    Record<string, unknown> | undefined
  >;
  return Object.entries(capabilities).flatMap(([group, flags]) =>
    Object.entries((flags ?? {}) as Record<string, boolean | undefined>)
      .filter(([method, flag]) =>
        flag === true && typeof groups[group]?.[method] !== "function"
      )
      .map(([method]) => `${group}.${method}`)
  );
}
