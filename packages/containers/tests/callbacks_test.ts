// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import type {
  ProviderAccountAction,
  ProviderAttemptState,
  ProvidersCapability,
  ProviderStart,
} from "@otk/protocol";
import { relayProviders } from "../callbacks.ts";

Deno.test("provider relay preserves every capability and binds the inner receiver", async () => {
  const input: Extract<ProviderStart, { kind: "external" }> = {
    kind: "external",
    integrationID: "fixture-agent",
    methodID: "fixture-login",
    signIn: true,
  };
  const signal = new AbortController().signal;
  const launch = { argv: ["fixture-cli"] as const, cwd: "/work" };
  const models = {
    agents: [],
    catalog: { defaultState: "unknown" as const, providers: [] },
  };
  const listen = () => {};
  const unsubscribe = () => {};
  const account: ProviderAccountAction = {
    kind: "remove",
    integrationID: input.integrationID,
    connectionID: "fixture-connection",
  };
  const inner: Required<ProvidersCapability> = {
    usage(active) {
      assertStrictEquals(this, inner);
      assertStrictEquals(active, signal);
      return Promise.resolve({ observedAt: 1, entries: [] });
    },
    list(target, active) {
      assertStrictEquals(this, inner);
      assertEquals(target, { directory: "/work" });
      assertStrictEquals(active, signal);
      return Promise.resolve([]);
    },
    signIn(start) {
      assertStrictEquals(this, inner);
      assertStrictEquals(start, input);
      return launch;
    },
    signInToolID(start) {
      assertStrictEquals(this, inner);
      assertStrictEquals(start, input);
      return Promise.resolve("fixture-tool");
    },
    observe(listener) {
      assertStrictEquals(this, inner);
      assertStrictEquals(listener, listen);
      return unsubscribe;
    },
    account(action) {
      assertStrictEquals(this, inner);
      assertStrictEquals(action, account);
      return Promise.resolve();
    },
    readAgentModels(target, active) {
      assertStrictEquals(this, inner);
      assertEquals(target, { directory: "/work" });
      assertStrictEquals(active, signal);
      return Promise.resolve(models);
    },
    start(start) {
      assertStrictEquals(this, inner);
      assertStrictEquals(start, input);
      return Promise.resolve(null);
    },
  };
  const relayed = relayProviders(inner, {
    open() {
      throw new Error("Expected no OAuth callback");
    },
    close() {},
  });

  assertEquals(Object.keys(relayed).sort(), Object.keys(inner).sort());
  assertEquals(await relayed.list({ directory: "/work" }, signal), []);
  assertEquals(await relayed.usage!(signal), { observedAt: 1, entries: [] });
  assertStrictEquals(relayed.signIn!(input), launch);
  assertEquals(await relayed.signInToolID!(input), "fixture-tool");
  assertStrictEquals(relayed.observe(listen), unsubscribe);
  await relayed.account(account);
  assertStrictEquals(
    await relayed.readAgentModels!({ directory: "/work" }, signal),
    models,
  );
  assertEquals(await relayed.start(input), null);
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

Deno.test("OAuth relay stays open across transient status or complete errors until terminal status", async () => {
  const generation = new AbortController();
  let statusCalls = 0;
  let completeShouldFail = true;
  const inner: ProvidersCapability = {
    list: () => Promise.resolve([]),
    account: () => Promise.resolve(),
    observe: () => () => {},
    start: () =>
      Promise.resolve({
        info: {
          kind: "oauth",
          url:
            "https://example.test/?redirect_uri=http%3A%2F%2Flocalhost%3A12346%2Fcb",
          instructions: "Sign in",
          mode: "auto",
          expires: Date.now() + 5000,
        },
        signal: generation.signal,
        status: () => {
          statusCalls++;
          if (statusCalls === 1) {
            return Promise.reject(new Error("transient poll failure"));
          }
          return Promise.resolve("complete");
        },
        complete: () =>
          completeShouldFail
            ? Promise.reject(new Error("invalid pasted URL"))
            : Promise.resolve(),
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
  assertEquals(opened, true);
  await assertRejects(() => handle.status(), Error, "transient poll failure");
  assertEquals(opened, true);
  await assertRejects(
    () => handle.complete("bad"),
    Error,
    "invalid pasted URL",
  );
  assertEquals(opened, true);
  completeShouldFail = false;
  assertEquals(await handle.status(), "complete");
  assertEquals(opened, false);
});
