// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";

/** Values of OTK's own process that must never reach the place. */
const foreign = {
  OTK_TEST_PRIVATE: "otk-private",
  ANTHROPIC_AUTH_TOKEN: "otk-token",
  CLAUDE_CONFIG_DIR: "/otk/claude",
  NODE_OPTIONS: "--otk-option",
  TRACEPARENT: "otk-trace",
};

/** Put them in this process's environment until disposed. */
export function foreignEnvironment() {
  const previous = Object.keys(foreign).map((name) =>
    [name, Deno.env.get(name)] as const
  );
  for (const [name, value] of Object.entries(foreign)) {
    Deno.env.set(name, value);
  }
  return {
    [Symbol.dispose]() {
      for (const [name, value] of previous) {
        if (value === undefined) Deno.env.delete(name);
        else Deno.env.set(name, value);
      }
    },
  };
}

/** `seen` is the output of `env` in the child. */
export function assertNothingForeign(seen: string) {
  const names = seen.split("\n").map((line) => line.split("=")[0]);
  for (const [name, value] of Object.entries(foreign)) {
    assert(!names.includes(name), name);
    assert(!seen.includes(value), value);
  }
}
