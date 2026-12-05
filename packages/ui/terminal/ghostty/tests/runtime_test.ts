// SPDX-License-Identifier: MIT
import { assert, assertEquals } from "@std/assert";
import { GhosttyRuntime } from "../runtime.ts";

Deno.test("GhosttyRuntime alone acquires the bundled VT engine and PTY trampoline", async () => {
  const nativeFetch = globalThis.fetch;
  const requested: URL[] = [];
  globalThis.fetch = (input) => {
    assert(input instanceof URL);
    requested.push(input);
    return nativeFetch(input);
  };
  try {
    const runtime = await GhosttyRuntime.load();
    assert(runtime.memory instanceof WebAssembly.Memory);
    assertEquals(requested.map((url) => url.href), [
      new URL("../vendor/ghostty-vt.wasm", import.meta.url).href,
      new URL("../vendor/ghostty-write-pty.wasm", import.meta.url).href,
    ]);
  } finally {
    globalThis.fetch = nativeFetch;
  }
});
