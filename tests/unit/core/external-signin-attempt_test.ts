// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  OperationFailure,
  type ProviderStartResult,
  type SignInGuidedState,
  type SignInTerminal,
} from "@otk/protocol";
import { type HarnessSink, recognizeCodePromptSignIn } from "@otk/harness";
import {
  createDockerHarness,
  resolveDockerConfig,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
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
import {
  type SignInExitOutcome,
  TerminalHost,
} from "../../../core/terminals/host.ts";
import { bounded, test } from "../../support/resources.ts";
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

test("container provider sign-in starts guided and verifies the selected tool before binding", async () => {
  const root = await fixture();
  const terminal = { ...terminalFixture, instance: "work" };
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const bound = Promise.withResolvers<void>();
  const events: string[] = [];
  const url = "https://auth.example.test/authorize?state=container";
  const launch = { argv: ["fixture-cli"] as const, cwd: root };
  const terminals = await TerminalHost.start({
    statePath: root,
    dataDir: root,
    environment: {},
    signal: new AbortController().signal,
  });
  terminals.prepareSignIn = (instance, spec) => {
    assertEquals(instance, terminal.instance);
    assertEquals(spec, launch);
    return Promise.resolve(() =>
      Promise.resolve({
        terminal,
        observe(_signal, onOutput) {
          onOutput?.(
            new TextEncoder().encode(`Visit: ${url}\nPaste code here >`),
          );
          return exit.promise;
        },
        write: () => Promise.resolve(),
        close() {
          events.push("close");
          return Promise.resolve();
        },
      })
    );
  };

  const container = createDockerHarness({
    config: resolveDockerConfig(SHIPPED_TEMPLATE, terminal.instance, {
      HOME: root,
    }),
    statePath: root,
    runner: () => Promise.reject(new Error("Unexpected container command")),
    makeInner: () =>
      stub({
        providers: {
          list: () => Promise.resolve([]),
          observe: () => () => {},
          account: () => Promise.resolve(),
          signIn: () => launch,
          signInToolID: () => Promise.resolve("fixture-tool"),
          start: (input) => {
            if (input.kind === "external" && !input.signIn) {
              events.push("bind");
              bound.resolve();
            }
            return Promise.resolve(null);
          },
        },
        externalTools: {
          list: () => [],
          refresh() {},
          launch: (id) => id === "fixture-tool" ? launch : undefined,
          recognizer: (id) =>
            id === "fixture-tool" ? recognizeCodePromptSignIn : undefined,
          verify: (id) => {
            assertEquals(id, "fixture-tool");
            events.push("verify");
            return Promise.resolve("signed-in");
          },
        },
      }),
  });
  const harness = stub(container.capabilities);
  const db = new OtkDb(root, [sessionOwnersMigrations], { busyms: 0 });
  const instances = new InstanceRegistry({
    id: terminal.instance,
    kind: "container",
  }, harness);
  const rpc = new RpcRegistry(harness, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, harness, terminals);
  let attempt: ProviderStartResult = null;
  try {
    await instances.default.start({} as HarnessSink);
    instances.default.connectionState = "connected";
    attempt = await rpc.dispatch("providers.start", {
      instance: terminal.instance,
      integrationID: "fixture-agent",
      kind: "external",
      methodID: "fixture-login",
      signIn: true,
    }, {
      id: "container-guided",
      signal: new AbortController().signal,
      defer() {},
    }) as ProviderStartResult;
    assertEquals(attempt?.info, { kind: "terminal", terminal, guided: true });
    const params = { id: attempt!.id };
    assertEquals(await rpc.dispatch("providers.guided", params), {
      kind: "ready",
      url,
      inputKind: "code",
    });
    exit.resolve({ reason: "exited", exitCode: 0 });
    await bounded("bind the provider after verified sign-in", bound.promise);
    await flush();
    assertEquals(await rpc.dispatch("providers.status", params), "complete");
    assertEquals(events, ["close", "verify", "bind"]);
  } finally {
    if (attempt) await rpc.dispatch("providers.cancel", { id: attempt.id });
    exit.resolve({ reason: "closed", exitCode: null });
    await instances.default.stop();
    await terminals.stop();
    db.close();
  }
});

Deno.test("createTerminalSignInAttempt: guided flow streams output, validates & writes code, retries invalid code, and reveals on failure/timeout", async () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  const exit = Promise.withResolvers<SignInExitOutcome>();
  const written: string[] = [];
  let pushOutput: ((bytes: Uint8Array) => void) | undefined;
  const url = "https://auth.example.test/oauth/authorize?code=true&state=test";
  const handle = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: (_signal, onOutput) => {
      pushOutput = onOutput;
      return exit.promise;
    },
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-in"),
    recognize: recognizeCodePromptSignIn,
    writeInput: (text) => {
      written.push(text);
      return Promise.resolve();
    },
    startingTimeoutMs: 60_000,
  });

  assertEquals(handle.info, {
    kind: "terminal",
    terminal: terminalFixture,
    guided: true,
  });
  assertEquals(handle.guided?.(), { kind: "starting" });

  // Rejects complete() before ready.
  const notReady = await assertRejects(
    () => handle.complete("abc"),
    OperationFailure,
  );
  assertEquals(notReady.code, "providers.code");
  assertEquals(written, []);

  // Streaming recognized URL + prompt moves to ready.
  pushOutput!(enc(`Open ${url}\r\nPaste code here if prompted > `));
  assertEquals(handle.guided?.(), { kind: "ready", url, inputKind: "code" });

  // Rejects empty or control characters.
  for (const bad of ["", "   ", "abc\ndef", "abc\rdef", "abc\x1bdef"]) {
    const err = await assertRejects(
      () => handle.complete(bad),
      OperationFailure,
    );
    assertEquals(err.code, "providers.code");
  }
  assertEquals(written, []);

  // Valid code trims and writes with CR, transitioning to submitting.
  await handle.complete("  code-123  ");
  assertEquals(written, ["code-123\r"]);
  assertEquals(handle.guided?.(), {
    kind: "submitting",
    url,
    inputKind: "code",
  });

  // Rejects duplicate complete while submitting.
  await assertRejects(() => handle.complete("code-456"), OperationFailure);

  // CLI invalid-code feedback returns to ready with error and allows retry.
  pushOutput!(
    enc(
      "\r\nInvalid code. Please make sure the full code was copied.\r\nPaste code here if prompted > ",
    ),
  );
  assertEquals(handle.guided?.(), {
    kind: "ready",
    url,
    inputKind: "code",
    error: "Invalid code. Please make sure the full code was copied.",
  });
  await handle.complete("code-good");
  assertEquals(written, ["code-123\r", "code-good\r"]);
  assertEquals(handle.guided?.(), {
    kind: "submitting",
    url,
    inputKind: "code",
  });

  exit.resolve({ reason: "exited", exitCode: 0 });
  await flush();
  assertEquals(await handle.status(), "complete");
});

Deno.test("createTerminalSignInAttempt: guided writeInput error and starting timeout auto-reveal interactive", async () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  // 1. writeInput error reveals interactive.
  const exit1 = Promise.withResolvers<SignInExitOutcome>();
  let push1: ((bytes: Uint8Array) => void) | undefined;
  const url = "https://auth.example.test/oauth/authorize?code=true&state=err";
  const writeError = new Error("pty closed");
  const handle1 = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: (_signal, onOutput) => {
      push1 = onOutput;
      return exit1.promise;
    },
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-out"),
    recognize: recognizeCodePromptSignIn,
    writeInput: () => Promise.reject(writeError),
    startingTimeoutMs: 60_000,
  });
  push1!(enc(`${url}\nPaste code here > `));
  assertEquals(handle1.guided?.(), { kind: "ready", url, inputKind: "code" });
  const failure = await assertRejects(
    () => handle1.complete("abc"),
    OperationFailure,
  );
  assertEquals(failure.cause, writeError);
  assertEquals(handle1.guided?.(), { kind: "interactive" });
  await handle1.cancel();
  exit1.resolve({ reason: "closed", exitCode: null });

  // 2. starting timeout reveals interactive.
  const exit2 = Promise.withResolvers<SignInExitOutcome>();
  const handle2 = createTerminalSignInAttempt({
    terminal: terminalFixture,
    lifetime: new AbortController(),
    current: () => true,
    waitExit: () => exit2.promise,
    closeTerminal: () => Promise.resolve(),
    verifyTool: () => Promise.resolve("signed-out"),
    recognize: recognizeCodePromptSignIn,
    writeInput: () => Promise.resolve(),
    startingTimeoutMs: 25,
  });
  assertEquals(handle2.guided?.(), { kind: "starting" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assertEquals(handle2.guided?.(), { kind: "interactive" });
  await handle2.cancel();
  exit2.resolve({ reason: "closed", exitCode: null });
});

test("providers.guided and providers.complete route guided terminal attempts while rejecting non-guided terminals", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const submitted: string[] = [];
  let guidedState: SignInGuidedState = {
    kind: "ready",
    url: "https://auth.example.test/oauth/authorize?state=rpc",
    inputKind: "code",
  };
  let startCount = 0;
  const host = stub({
    providers: {
      list: () => Promise.resolve([]),
      observe: () => () => {},
      account: () => Promise.resolve(),
      start: () => {
        startCount++;
        const guided = startCount === 1;
        return Promise.resolve({
          signal: new AbortController().signal,
          info: guided
            ? { kind: "terminal", terminal: terminalFixture, guided: true }
            : { kind: "terminal", terminal: terminalFixture },
          status: () => Promise.resolve("pending"),
          guided: guided ? () => guidedState : undefined,
          complete: (code: string) => {
            submitted.push(code);
            guidedState = {
              kind: "submitting",
              url: "https://auth.example.test/oauth/authorize?state=rpc",
              inputKind: "code",
            };
            return Promise.resolve();
          },
          cancel: () => Promise.resolve(),
        });
      },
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
    id: "req-guided",
    signal: new AbortController().signal,
    defer() {},
  };
  const makeExecution = (): RequestExecution => ({
    signal: new AbortController().signal,
    key: { clientID: "test", key: "k", window: "w" },
    principal: "owner",
    pinInstance() {},
    progress() {},
    checkpoint: () => Promise.resolve(),
    beforeEffect: () => Promise.resolve(),
    local() {
      throw new Error("Expected native effect");
    },
  });
  try {
    await instances.default.start({} as HarnessSink);
    instances.default.connectionState = "connected";

    const guidedAttempt = await rpc.prepare("providers.start", {
      instance: "host",
      integrationID: "fixture-agent",
      kind: "command",
      methodID: "cmd",
    }).run(makeExecution(), request) as { id: string };
    assertEquals(
      await rpc.prepare("providers.guided", { id: guidedAttempt.id }).run(
        makeExecution(),
      ),
      {
        kind: "ready",
        url: "https://auth.example.test/oauth/authorize?state=rpc",
        inputKind: "code",
      },
    );
    await rpc.prepare("providers.complete", {
      id: guidedAttempt.id,
      code: "rpc-code",
    }).run(makeExecution());
    assertEquals(submitted, ["rpc-code"]);
    assertEquals(
      await rpc.prepare("providers.guided", { id: guidedAttempt.id }).run(
        makeExecution(),
      ),
      {
        kind: "submitting",
        url: "https://auth.example.test/oauth/authorize?state=rpc",
        inputKind: "code",
      },
    );

    const plainAttempt = await rpc.prepare("providers.start", {
      instance: "host",
      integrationID: "plain-agent",
      kind: "command",
      methodID: "cmd",
    }).run(makeExecution(), request) as { id: string };
    assertEquals(
      await rpc.prepare("providers.guided", { id: plainAttempt.id }).run(
        makeExecution(),
      ),
      null,
    );
    const rejected = await assertRejects(
      () =>
        rpc.prepare("providers.complete", {
          id: plainAttempt.id,
          code: "nope",
        }).run(makeExecution()),
      OperationFailure,
    );
    assertEquals(rejected.code, "providers.code");
  } finally {
    await instances.default.stop();
    db.close();
  }
});
