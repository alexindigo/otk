// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { OperationFailure, type SignInTerminal } from "@otk/protocol";
import type { HarnessSink } from "@otk/harness";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import {
  createTerminalSignInAttempt,
  registerProviders,
} from "../../../core/features/providers.ts";
import { hostedProviders } from "../../../core/reports/hosted-providers.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";
import type { SignInExitOutcome } from "../../../core/terminals/host.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";

const terminalFixture: SignInTerminal = {
  id: "42",
  instance: "host",
  token: "tok-1",
};

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

Deno.test("createTerminalSignInAttempt: clean exit -> close -> fresh verify -> single bind -> complete", async () => {
  const events: string[] = [];
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const lifetime = new AbortController();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime,
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => {
      events.push("close");
      return Promise.resolve();
    },
    verifyTool: () => {
      events.push("verify");
      return Promise.resolve("signed-in");
    },
    bindProvider: () => {
      events.push("bind");
      return Promise.resolve();
    },
  });
  assertEquals(handle.info, { kind: "terminal", terminal: terminalFixture });
  assertEquals(await handle.status(), "pending");
  exit.resolve({ reason: "exited", exitCode: 0 });
  await flush();
  assertEquals(await handle.status(), "complete");
  assertEquals(events, ["close", "verify", "bind"]);
  await assertRejects(() => handle.complete("123"), Error, "terminal");
});

Deno.test("createTerminalSignInAttempt: standalone tool completes without bindProvider", async () => {
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-in"),
  });
  exit.resolve({ reason: "exited", exitCode: 0 });
  await flush();
  assertEquals(await handle.status(), "complete");
});

Deno.test("createTerminalSignInAttempt: unauthenticated exit rejects with providers.attempt and skips bindProvider", async () => {
  let bound = 0;
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-out"),
    bindProvider: () => {
      bound++;
      return Promise.resolve();
    },
  });
  exit.resolve({ reason: "exited", exitCode: 1 });
  await flush();
  const error = await assertRejects(() => handle.status(), OperationFailure);
  assertEquals(error.code, "providers.attempt");
  assertEquals(
    error.facts?.reason,
    "Sign-in did not complete in the terminal. Review the terminal output and try again.",
  );
  assertEquals(bound, 0);
});

Deno.test("createTerminalSignInAttempt: CLI signed-in + bindProvider failure gives retryable Connect reason", async () => {
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-in"),
    bindProvider: () => Promise.reject(new Error("native bind failed")),
  });
  exit.resolve({ reason: "exited", exitCode: 0 });
  await flush();
  const error = await assertRejects(() => handle.status(), OperationFailure);
  assertEquals(error.code, "providers.attempt");
  assertEquals(
    error.facts?.reason,
    "Signed in to the CLI, but connecting the provider failed. Click Connect to retry.",
  );
});

Deno.test("createTerminalSignInAttempt: daemon disconnect fails with disconnect reason", async () => {
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-out"),
  });
  exit.resolve({ reason: "disconnected", exitCode: null });
  await flush();
  const error = await assertRejects(() => handle.status(), OperationFailure);
  assertEquals(error.code, "providers.attempt");
  assertEquals(
    error.facts?.reason,
    "The sign-in terminal disconnected before sign-in finished. Start sign-in again.",
  );
});

Deno.test("createTerminalSignInAttempt: cancel aborts lifetime, closes terminal idempotently, and skips bind", async () => {
  const exit = Promise.withResolvers<SignInExitOutcome>();
  let closes = 0;
  let binds = 0;
  const lifetime = new AbortController();
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime,
    current: () => true,
    waitExit: () => exit.promise,
    closeTerminal: () => {
      closes++;
      return Promise.resolve();
    },
    verifyTool: () => Promise.resolve("signed-in"),
    bindProvider: () => {
      binds++;
      return Promise.resolve();
    },
  });
  await handle.cancel();
  await handle.cancel();
  assertEquals(lifetime.signal.aborted, true);
  assertEquals(closes, 1);
  exit.resolve({ reason: "closed", exitCode: null });
  await flush();
  assertEquals(binds, 0);
});

test("providers.tool.refresh awaits async refresh and providers.cancel checks beforeEffect before retiring", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const refreshDeferred = Promise.withResolvers<void>();
  let cancelled = 0;
  let statusCalls = 0;
  const host = stub({
    externalTools: {
      list: () => [],
      refresh: () => refreshDeferred.promise,
      launch: () => undefined,
    },
    providers: {
      list: () => Promise.resolve([]),
      observe: () => () => {},
      account: () => Promise.resolve(),
      start: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          info: { kind: "command", expires: Date.now() + 60_000 },
          status: () => {
            statusCalls++;
            return Promise.reject(
              new OperationFailure("rejected", "providers.attempt", undefined, {
                reason: "Sign-in did not complete.",
              }),
            );
          },
          complete: () => Promise.resolve(),
          cancel: () => {
            cancelled++;
            return Promise.resolve();
          },
        }),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, host);
  const request = {
    id: "req-1",
    signal: new AbortController().signal,
    defer() {},
  };
  const makeExecution = (
    beforeEffect: () => Promise<void>,
  ): RequestExecution => ({
    signal: new AbortController().signal,
    key: { clientID: "test", key: "k", window: "w" },
    principal: "owner",
    pinInstance() {},
    progress() {},
    checkpoint: () => Promise.resolve(),
    beforeEffect,
    local() {
      throw new Error("Expected native effect");
    },
  });
  try {
    await instances.default.start({} as HarnessSink);
    instances.default.connectionState = "connected";

    // 1. providers.tool.refresh awaits async refresh()
    let refreshSettled = false;
    const refreshing = rpc.dispatch("providers.tool.refresh", {
      instance: "host",
      toolID: "fixture-tool",
    }).then(() => {
      refreshSettled = true;
    });
    await flush();
    assertEquals(refreshSettled, false);
    refreshDeferred.resolve();
    await refreshing;
    assertEquals(refreshSettled, true);

    // 2. providers.cancel does not retire when beforeEffect() rejects
    const started = await rpc.prepare("providers.start", {
      instance: "host",
      integrationID: "fixture",
      kind: "command",
      methodID: "cmd",
    }).run(makeExecution(() => Promise.resolve()), request) as { id: string };
    await assertRejects(
      () =>
        rpc.prepare("providers.cancel", { id: started.id }).run(
          makeExecution(() => Promise.reject(new Error("fence failed"))),
        ),
      Error,
      "fence failed",
    );
    assertEquals(cancelled, 0);
    // Attempt is still owned and can be cancelled on retry.
    await rpc.prepare("providers.cancel", { id: started.id }).run(
      makeExecution(() => Promise.resolve()),
    );
    assertEquals(cancelled, 1);

    // 3. providers.status retires the attempt when handle.status() throws providers.attempt
    const second = await rpc.prepare("providers.start", {
      instance: "host",
      integrationID: "fixture",
      kind: "command",
      methodID: "cmd",
    }).run(makeExecution(() => Promise.resolve()), request) as { id: string };
    const firstErr = await assertRejects(
      () =>
        rpc.prepare("providers.status", { id: second.id }).run(
          makeExecution(() => Promise.resolve()),
        ),
      OperationFailure,
    );
    assertEquals(firstErr.facts?.reason, "Sign-in did not complete.");
    assertEquals(statusCalls, 1);
    const secondErr = await assertRejects(
      () =>
        rpc.prepare("providers.status", { id: second.id }).run(
          makeExecution(() => Promise.resolve()),
        ),
      OperationFailure,
    );
    assertEquals(
      secondErr.facts?.reason,
      "This sign-in attempt is no longer available. Start a new sign-in.",
    );
    assertEquals(statusCalls, 1);
  } finally {
    await instances.default.stop();
    db.close();
  }
});

Deno.test("hostedProviders.signInToolID discovers cold toolRoutes and removes stale directory entries", async () => {
  const life = new AbortController();
  let offered = true;
  let listCalls = 0;
  const capability = hostedProviders(
    {
      list: () => {
        listCalls++;
        return Promise.resolve({
          items: offered
            ? [{
              id: "fixture-agent",
              name: "Fixture Agent",
              methods: [{
                kind: "external",
                id: "fixture-login",
                label: "Fixture CLI",
                source: {
                  description: "Uses Fixture CLI",
                  state: "signed-out",
                  toolID: "fixture-tool",
                  signIn: true,
                },
              }],
              connections: [],
            }]
            : [],
        });
      },
      start: () => Promise.resolve({}),
      attempt: () => Promise.resolve({ state: "complete" }),
      complete: () => Promise.resolve({}),
      cancel: () => Promise.resolve({}),
      account: () => Promise.resolve({}),
    },
    () => true,
    {
      tools: {
        launch: () => ({ argv: ["fixture-cli"], cwd: "/home" }),
      },
      signal: () => life.signal,
      call: (signal) => ({
        signal: signal ?? new AbortController().signal,
      }),
      result: (promise) => promise,
      observe: () => () => {},
      models: () => ({
        agents: [],
        catalog: { defaultState: "unknown", providers: [] },
      }),
    },
  )!;

  // Cold start without prior list() populates toolRoutes via signInToolID().
  const resolved = await capability.signInToolID!({
    directory: "/work",
    integrationID: "fixture-agent",
    kind: "external",
    methodID: "fixture-login",
    signIn: true,
  });
  assertEquals(resolved, "fixture-tool");
  assertEquals(listCalls, 1);

  // Warm cache hit does not re-call list().
  const warm = await capability.signInToolID!({
    directory: "/work",
    integrationID: "fixture-agent",
    kind: "external",
    methodID: "fixture-login",
    signIn: true,
  });
  assertEquals(warm, "fixture-tool");
  assertEquals(listCalls, 1);

  // Subsequent list() without the integration removes stale directory route.
  offered = false;
  await capability.list({ directory: "/work" });
  assertEquals(
    capability.signIn!({
      directory: "/work",
      integrationID: "fixture-agent",
      kind: "external",
      methodID: "fixture-login",
      signIn: true,
    }),
    undefined,
  );
});
