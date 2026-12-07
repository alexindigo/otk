// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createMemo, createRoot, flush } from "solid-js";
import { bindRequestResponse } from "../components/request-response.ts";

function verifyRequestBinding() {
  let value = "pending";
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return function unsubscribe() {
      listeners.delete(listener);
    };
  }
  const mounted = createRoot((dispose) => ({
    dispose,
    read: createMemo(bindRequestResponse(() => value, subscribe)),
  }));
  try {
    flush();
    assertEquals(mounted.read(), "pending");
    assertEquals(listeners.size, 1);
    value = "sending";
    for (const listener of listeners) listener();
    flush();
    assertEquals(mounted.read(), "sending");
  } finally {
    mounted.dispose();
  }
  assertEquals(listeners.size, 0);
}

if (import.meta.main) verifyRequestBinding();
else {
  Deno.test("request response observers read current state and detach at unmount", async function requestResponseObserver() {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
