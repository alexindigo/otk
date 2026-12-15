// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ProviderAttemptState, ProvidersCapability } from "@otk/protocol";
import { relayProviders } from "../callbacks.ts";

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
      open: ({ host, port }) => {
        assertEquals({ host, port }, { host: "localhost", port: 12345 });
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
