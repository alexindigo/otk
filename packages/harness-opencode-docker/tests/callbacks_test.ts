// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  OperationFailure,
  type ProviderAttemptState,
  type ProvidersCapability,
} from "@otk/protocol";
import { callbackPort, CallbackRelays, relayProviders } from "../callbacks.ts";

Deno.test("relay parses only supported loopback redirect targets", () => {
  const url = (target: string) =>
    `https://login.example/?redirect_uri=${encodeURIComponent(target)}`;
  assertEquals(callbackPort(url("http://localhost:52678/callback")), 52678);
  assertEquals(callbackPort(url("http://127.0.0.1/callback")), 80);
  assertEquals(callbackPort(url("https://localhost/callback")), 443);
  assertEquals(
    callbackPort(url("http://localhost.example:52678/callback")),
    undefined,
  );
  assertEquals(callbackPort("https://login.example/device"), undefined);
});

Deno.test("relay reserves the port for one exact instance and host mode does not bind", async () => {
  const free = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = free.addr;
  const a = new CallbackRelays("otk-oc-a", "pasta", () => true);
  const b = new CallbackRelays("otk-oc-b", "pasta", () => true);
  const host = new CallbackRelays("otk-oc-host", "host", () => true);
  const occupied = assertThrows(() => a.open({ port }), OperationFailure);
  assertEquals(
    occupied.facts?.reason?.includes(`port ${port} is already in use`),
    true,
  );
  assertEquals(host.open({ port }).relayed, false);
  free.close();
  const handle = a.open({ port });
  try {
    const collision = assertThrows(() => b.open({ port }), OperationFailure);
    assertEquals(collision.facts?.reason?.includes("by otk-oc-a"), true);
  } finally {
    a.close(handle);
  }
  // Deno's pending accept can retain the closing listener until it settles.
  await new Promise((resolve) => setTimeout(resolve, 0));
  b.open({ port });
  b.stop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const proof = Deno.listen({ hostname: "127.0.0.1", port });
  proof.close();
});

Deno.test("OAuth relay follows terminal status, completion, cancellation and generation abort", async () => {
  for (const end of ["status", "complete", "cancel", "abort"]) {
    const generation = new AbortController();
    let status: ProviderAttemptState = "pending";
    const inner: ProvidersCapability = {
      list: () => Promise.resolve([]),
      account: () => Promise.resolve(),
      observe: () => () => {},
      start: () =>
        Promise.resolve({
          info: {
            kind: "oauth",
            url:
              "https://example.test/?redirect_uri=http%3A%2F%2Flocalhost%3A12345",
            instructions: "Sign in",
            mode: "auto",
            expires: Date.now() + 5000,
          },
          signal: generation.signal,
          status: () => Promise.resolve(status),
          complete: () => Promise.resolve(),
          cancel: () => Promise.resolve(),
        }),
    };
    let opened = false;
    const wrapped = relayProviders(inner, {
      open: ({ port }) => {
        opened = true;
        return { port, relayed: true };
      },
      close: () => {
        opened = false;
      },
    });
    const handle = (await wrapped.start({
      kind: "oauth",
      methodID: "test",
      integrationID: "test",
    }))!;
    assertEquals(await handle.status(), "pending");
    assertEquals(opened, true);
    if (end === "status") {
      status = "failed";
      await handle.status();
    }
    if (end === "complete") await handle.complete("fixture");
    if (end === "cancel") await handle.cancel();
    if (end === "abort") generation.abort();
    assertEquals(opened, false, end);
  }
});
