// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type {
  ExternalProviderSource,
  ExternalToolRow,
  ProviderIntegration,
  SignInGuidedState,
} from "@otk/protocol";
import {
  operationFailureNote,
  type OperationReport,
} from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";
import {
  createProviderControls,
  externalProviderView,
  externalToolMenuActions,
  statusPollRetryDelay,
} from "../providers.ts";
import { Rpc } from "../rpc.ts";
import { createState } from "../state.ts";

Deno.test("program account labels preserve custom names and fall back honestly", async () => {
  const {
    formatProviderAccount,
    providerAccountParts,
    projectProgramAccounts,
  } = await import("../providers.ts");
  const email = "user@example.test";
  const account = { email, plan: "Pro", org: "Example org" };
  assertEquals(formatProviderAccount(account), `${email} (Pro)`);
  assertEquals(formatProviderAccount({ org: "Example org" }), "Example org");
  assertEquals(formatProviderAccount({ plan: "Pro" }), undefined);
  assertEquals(providerAccountParts("Provider", "Provider", account), {
    primary: `${email} (Pro)`,
    title: `${email} (Pro) (Example org)`,
  });
  assertEquals(providerAccountParts("Work", "Provider", account), {
    primary: "Work",
    secondary: `${email} (Pro)`,
    title: `Work - ${email} (Pro)`,
  });
  assertEquals(providerAccountParts("Work", "Provider"), {
    primary: "Work",
    title: "Work",
  });
  const active = {
    kind: "credential",
    id: "a",
    label: "Default",
    method: "oauth",
    needsAuth: false,
    account,
  } as const;
  const integration = {
    id: "fixture",
    name: "Provider",
    methods: [],
    connections: [active],
  };
  const row = {
    integration,
    active,
    otherAccounts: [],
    connected: true,
    connectionLabel: "Connected",
  };
  const tool: ExternalToolRow = {
    id: "fixture",
    name: "Tool",
    source: { description: "Tool sign-in", state: "signed-in" },
  };
  const tools = {
    rows: [tool, {
      ...tool,
      id: "offline",
      source: { ...tool.source, state: "signed-out" as const },
    }],
  };
  assertEquals(projectProgramAccounts({ tag: "first-loading" }, tools), {
    tag: "loading",
    items: [],
  });
  assertEquals(
    projectProgramAccounts(
      { tag: "unsupported", reason: "Unavailable" },
      tools,
    ),
    { tag: "unavailable", items: [] },
  );
  assertEquals(
    projectProgramAccounts({ tag: "failed", cause: "Offline" }, tools),
    { tag: "failed", items: [] },
  );
  assertEquals(
    projectProgramAccounts({
      tag: "ready",
      value: {
        choices: [row],
        empty: false,
        visible: [row, {
          ...row,
          integration: { ...integration, id: "inactive" },
          active: { ...active, needsAuth: true },
        }],
      },
    }, tools),
    {
      tag: "ready",
      items: [
        {
          key: "provider:fixture",
          name: "Provider",
          account: `${email} (Pro)`,
        },
        { key: "tool:fixture", name: "Tool", account: "Signed in" },
      ],
    },
  );
});

Deno.test("sign-in account display waits for a new active credential", async () => {
  const { newlyConnectedProviderAccount } = await import("../providers.ts");
  const previous = {
    kind: "credential",
    id: "previous",
    label: "Provider",
    method: "oauth",
    needsAuth: false,
    account: { email: "previous@example.test" },
  } as const;
  const current = {
    ...previous,
    id: "current",
    account: { email: "current@example.test" },
  };
  assertEquals(newlyConnectedProviderAccount([previous], previous), undefined);
  assertEquals(
    newlyConnectedProviderAccount([previous], current),
    current.account,
  );
  assertEquals(
    newlyConnectedProviderAccount([previous], { ...current, id: previous.id }),
    current.account,
  );
  assertEquals(
    newlyConnectedProviderAccount([previous], { ...current, needsAuth: true }),
    undefined,
  );
});

Deno.test("program account inventory shares one watch and read stream per exact target", async () => {
  const { acquireProviderInventory } = await import("../server-providers.ts");
  const rpc = new Rpc(() => {});
  const reads: [string, unknown][] = [];
  const initialRead = Promise.withResolvers<void>();
  const directoryRead = Promise.withResolvers<void>();
  const listeners = new Set<() => Promise<void> | void>();
  let watches = 0;
  let released = 0;
  Object.assign(rpc, {
    start(method: string) {
      assertEquals(method, "providers.watch");
      watches++;
      return { result: Promise.resolve(null), release: () => released++ };
    },
    call(method: string, params: unknown) {
      reads.push([method, params]);
      if (reads.length === 2) initialRead.resolve();
      if (reads.length === 6) directoryRead.resolve();
      return Promise.resolve([]);
    },
  });
  const observe = (listener: () => Promise<void> | void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const scoped = (directory?: string) =>
    acquireProviderInventory(
      "test-server",
      "target",
      createProviderControls(rpc, createState, { instance: "place" }, {
        externalTools: true,
      }),
      directory,
      observe,
    );
  const first = scoped();
  const second = scoped();
  try {
    assertStrictEquals(second.list, first.list);
    assertStrictEquals(second.tools, first.tools);
    assertStrictEquals(second.changed, first.changed);
    assertEquals(watches, 1);
    assertEquals(listeners.size, 1);
    await initialRead.promise;
    assertEquals(reads.map(([method]) => method).sort(), [
      "providers.list",
      "providers.tools",
    ]);
    await second.changed();
    assertEquals(reads.length, 4);
    const directory = scoped("/exact");
    try {
      await directoryRead.promise;
      assertEquals(watches, 2);
      assertEquals(listeners.size, 2);
      assert(reads.some(([method, params]) =>
        method === "providers.list" &&
        (params as { directory?: string }).directory === "/exact"
      ));
    } finally {
      directory.release();
    }
    first.release();
    assertEquals(released, 1);
    assertEquals(listeners.size, 1);
  } finally {
    first.release();
    second.release();
  }
  assertEquals(released, 2);
  assertEquals(listeners.size, 0);
});

Deno.test("only tools that can sign out and are signed in offer account actions", () => {
  const source: ExternalProviderSource = {
    description: "Fixture tool",
    state: "signed-in",
    signOut: true,
    signIn: true,
  };
  assertEquals(externalToolMenuActions(source), {
    signOut: true,
    switchAccount: true,
  });
  assertEquals(externalToolMenuActions({ ...source, signIn: undefined }), {
    signOut: true,
    switchAccount: false,
  });
  for (
    const unavailable of [
      undefined,
      { ...source, signOut: false },
      { ...source, state: "checking", lastGood: "signed-in" },
      { ...source, state: "unavailable", lastGood: "signed-in" },
      { ...source, state: "signed-out" },
      { ...source, state: "sign-in-needed" },
    ] satisfies (ExternalProviderSource | undefined)[]
  ) {
    assertEquals(externalToolMenuActions(unavailable), {
      signOut: false,
      switchAccount: false,
    });
  }
});

Deno.test("sign out uses its pinned dialog and waits for the latest tools readback", async () => {
  const rpc = new Rpc(() => {});
  const scope = {
    instance: "test",
    generation: "generation",
    principal: "view",
  };
  const requests: unknown[] = [];
  const first = Promise.withResolvers<ExternalToolRow[]>();
  const latest = Promise.withResolvers<ExternalToolRow[]>();
  const reading = Promise.withResolvers<void>();
  const reports: OperationReport[] = [];
  let reads = 0;
  let rejected = false;
  Object.assign(rpc, {
    call(method: string, params: unknown) {
      if (method === "providers.tools") {
        if (++reads === 1) {
          reading.resolve();
          return first.promise;
        }
        return latest.promise;
      }
      requests.push({ method, params });
      return rejected
        ? Promise.reject(new Error("refused"))
        : Promise.resolve(null);
    },
  });
  const controls = createProviderControls(rpc, createState, scope, {
    externalTools: true,
    report: (report) => {
      reports.push(report);
    },
  });
  const tools = controls.tools();
  let complete = false;
  const result = controls.signOutTool("tool", "Fixture", tools.refresh).then(
    (ok) => {
      complete = true;
      return ok;
    },
  );
  await reading.promise;
  assertEquals(controls.toolSignOutPending("tool"), true);
  assertEquals(controls.toolSignOutPending("other"), false);
  assertEquals(
    await controls.signOutTool("tool", "Fixture", tools.refresh),
    false,
  );
  const watch = tools.refresh();
  first.resolve([]);
  await Promise.resolve();
  assertEquals(complete, false);
  const signedOut: ExternalToolRow = {
    id: "tool",
    name: "Fixture",
    source: { description: "Fixture", state: "signed-out" },
  };
  latest.resolve([signedOut]);
  assertEquals(await result, true);
  assertEquals(controls.toolSignOutPending("tool"), false);
  assertEquals(tools.state.rows, [signedOut]);
  await watch;
  assertEquals(requests, [{
    method: "providers.tool.signOut",
    params: { ...scope, toolID: "tool" },
  }]);
  assertEquals(reports, []);
  rejected = true;
  assertEquals(
    await controls.signOutTool("tool", "Fixture", tools.refresh),
    false,
  );
  assertEquals(reads, 2);
  assertEquals(reports.length, 1);
  assertEquals(reports[0].facts?.action, "providers.tool.signOut");
  assertEquals(reports[0].facts?.target?.label, "Fixture");
  tools.dispose();
});

Deno.test("container sign-in uses single server attempt status polling with zero tool.refresh or second start", async () => {
  const external = {
    id: "claude-agent",
    name: "Claude Agent",
    methods: [{
      kind: "external",
      id: "claude-login",
      label: "Claude Code",
      source: {
        state: "sign-in-needed",
        description: "Claude Code in this container",
        toolID: "fixture-tool",
        signIn: true,
      },
    }],
    connections: [{
      kind: "credential",
      method: "external",
      id: "old-reference",
      label: "Claude Agent",
      needsAuth: true,
    }],
  } as const satisfies ProviderIntegration;
  const [method] = external.methods;
  const terminal = { id: "1", instance: "test", token: "fixture" };
  const completed = Promise.withResolvers<void>();
  const starts: unknown[] = [];
  const toolRefreshes: unknown[] = [];
  let statusCalls = 0;
  let listCalls = 0;
  let signedIn = false;
  const rpc = new Rpc(() => {});
  Object.assign(rpc, {
    start(name: string, params: unknown) {
      if (name !== "providers.start") {
        return { result: Promise.resolve(null), release() {} };
      }
      starts.push(params);
      return {
        result: Promise.resolve({
          id: "login",
          info: { kind: "terminal", terminal },
        }),
        release() {},
      };
    },
    call(name: string, params: unknown) {
      if (name === "providers.tool.refresh") {
        toolRefreshes.push(params);
        return Promise.resolve(null);
      }
      if (name === "providers.status") {
        statusCalls++;
        return Promise.resolve(signedIn ? "complete" : "pending");
      }
      if (name === "providers.list") {
        listCalls++;
        return Promise.resolve([{
          ...external,
          methods: [{
            ...method,
            source: {
              ...method.source,
              state: signedIn ? "signed-in" : "sign-in-needed",
            },
          }],
        }]);
      }
      return Promise.resolve(null);
    },
  });
  const controls = createProviderControls(
    rpc,
    createState,
    { instance: "test" },
    { externalTools: true },
  );
  const list = controls.list({ directory: "/work" });
  const signIn = controls.signIn(
    { directory: "/work", integrationID: external.id },
    () => {
      void list.refresh(true).then(() => {
        if (signIn.state.phase === "complete") completed.resolve();
      });
    },
    external.name,
    { list, integration: external },
  );
  try {
    await list.refresh();
    assertEquals(listCalls, 1);
    const input = {
      kind: "external",
      integrationID: external.id,
      methodID: method.id,
      directory: "/work",
    } as const;
    await signIn.connect({ ...input, signIn: true });
    assertEquals(signIn.state.phase, "waiting");
    assertEquals(signIn.state.terminal, terminal);
    // Zero list refresh on terminal open, zero tool.refresh polling, single providers.start.
    assertEquals(listCalls, 1);
    assertEquals(toolRefreshes, []);
    assertEquals(starts, [{ ...input, instance: "test", signIn: true }]);
    assertEquals(signIn.externalView(method)?.action, undefined);
    assertEquals(signIn.externalView(method)?.complete, false);

    signedIn = true;
    await completed.promise;
    assertEquals(signIn.state.phase, "complete");
    assertEquals(signIn.state.terminal, terminal);
    assertEquals(signIn.externalView(method)?.complete, true);
    assertEquals(starts.length, 1);
    assertEquals(toolRefreshes, []);
    assert(statusCalls >= 1);
  } finally {
    signIn.dispose();
    list.dispose();
  }
});

Deno.test("failed terminal sign-in keeps exited terminal visible, refreshes list, and allows retry replacement", async () => {
  const external = {
    id: "fixture-agent",
    name: "Fixture Agent",
    methods: [{
      kind: "external",
      id: "fixture-login",
      label: "Fixture CLI",
      source: {
        state: "signed-out",
        description: "Fixture CLI in this container",
        toolID: "fixture-tool",
        signIn: true,
      },
    }],
    connections: [],
  } as const satisfies ProviderIntegration;
  const [method] = external.methods;
  const firstTerminal = { id: "1", instance: "test", token: "tok-1" };
  const secondTerminal = { id: "2", instance: "test", token: "tok-2" };
  let startCount = 0;
  let changedCalls = 0;
  const failed = Promise.withResolvers<void>();
  const rpc = new Rpc(() => {});
  Object.assign(rpc, {
    start(name: string) {
      if (name !== "providers.start") {
        return { result: Promise.resolve(null), release() {} };
      }
      startCount++;
      return {
        result: Promise.resolve({
          id: `login-${startCount}`,
          info: {
            kind: "terminal",
            terminal: startCount === 1 ? firstTerminal : secondTerminal,
          },
        }),
        release() {},
      };
    },
    call(name: string) {
      if (name === "providers.status") {
        if (startCount === 1) {
          return Promise.reject(
            new RequestFailure({
              code: "providers.attempt",
              retry: "new-intent",
              diagnosticID: "signin-failed",
              diagnosticSource: "server",
              facts: { reason: "Sign-in did not complete in the terminal." },
            }),
          );
        }
        return Promise.resolve("pending");
      }
      if (name === "providers.list") return Promise.resolve([external]);
      return Promise.resolve(null);
    },
  });
  const controls = createProviderControls(
    rpc,
    createState,
    { instance: "test" },
    { externalTools: true },
  );
  const list = controls.list({ directory: "/work" });
  const signIn = controls.signIn(
    { directory: "/work", integrationID: external.id },
    () => {
      changedCalls++;
      if (signIn.state.phase === "failed") failed.resolve();
    },
    external.name,
    { list, integration: external },
  );
  try {
    await list.refresh();
    await signIn.connect({
      kind: "external",
      integrationID: external.id,
      methodID: method.id,
      directory: "/work",
      signIn: true,
    });
    await failed.promise;
    assertEquals(signIn.state.phase, "failed");
    assertEquals(signIn.state.terminal, firstTerminal);
    assertEquals(changedCalls, 1);
    assertEquals(signIn.externalView(method)?.action, "Sign in");

    await signIn.connect({
      kind: "external",
      integrationID: external.id,
      methodID: method.id,
      directory: "/work",
      signIn: true,
    });
    assertEquals(startCount, 2);
    assertEquals(signIn.state.phase, "waiting");
    assertEquals(signIn.state.terminal, secondTerminal);
  } finally {
    signIn.dispose();
    list.dispose();
  }
});

function fixture(unavailable?: string) {
  const rpc = new Rpc(() => {});
  const listReads: ReturnType<
    typeof Promise.withResolvers<ProviderIntegration[]>
  >[] = [];
  const requests: unknown[] = [];
  Object.assign(rpc, {
    start(method: unknown, params: unknown) {
      requests.push([method, params]);
      return { result: Promise.resolve(null), release() {} };
    },
    call(method: unknown, params: unknown) {
      requests.push([method, params]);
      const read = Promise.withResolvers<ProviderIntegration[]>();
      listReads.push(read);
      return read.promise;
    },
  });
  const reports: OperationReport[] = [];
  const list = createProviderControls(rpc, createState, {
    instance: "isolated",
  }, {
    unavailable,
    target: { sidecarId: "local", label: "Isolated" },
    report: (report) => {
      reports.push(report);
    },
  }).list({ directory: "/project" });
  return { list, listReads, reports, requests };
}

Deno.test("provider refresh joins the queued read and retains a scoped empty snapshot on failure", async () => {
  const { list, listReads, reports, requests } = fixture();
  assertEquals(list.state.tag, "first-loading");
  const first = list.refresh();
  await Promise.resolve();
  listReads[0].resolve([]);
  await first;
  assertEquals(list.state.tag, "ready");
  const lastGood = list.snapshot();
  assert(lastGood?.empty);

  const refresh = list.refresh();
  await Promise.resolve();
  assertEquals(list.state.tag, "refreshing");
  assertStrictEquals(list.snapshot(), lastGood);
  const queued = list.refresh();
  let settled = false;
  void queued.then(() => settled = true);
  listReads[1].resolve([]);
  await Promise.resolve();
  assertEquals(listReads.length, 3);
  assertEquals(list.state.tag, "refreshing");
  assert(!settled);
  const cause = new RequestFailure({
    code: "providers.fixture",
    retry: "new-intent",
    diagnosticID: "list-read-failure",
    diagnosticSource: "server",
    facts: { reason: "Instance returned a refused inventory response." },
  });
  listReads[2].reject(cause);
  await Promise.all([refresh, queued]);
  const failed = list.state;
  assert(failed.tag === "failed");
  assertStrictEquals(failed.cause, cause);
  assert(failed.lastGood?.empty);
  assertEquals(requests, [
    ["providers.watch", { instance: "isolated" }],
    ...Array.from(
      { length: 3 },
      () => ["providers.list", { directory: "/project", instance: "isolated" }],
    ),
  ]);
  assertEquals(reports.length, 1);
  assertStrictEquals(reports[0].cause, cause);
  assertEquals(reports[0].facts?.action, "providers.list");
  assertEquals(
    operationFailureNote(reports[0])?.dismissalKey,
    "list-read-failure",
  );
  list.dispose();
});

Deno.test("unsupported provider list never acquires a watch or a read", async () => {
  const { list, requests } = fixture("Provider settings unavailable");
  await list.refresh();
  assertEquals(list.state, {
    tag: "unsupported",
    reason: "Provider settings unavailable",
  });
  assertEquals(requests, []);
});
Deno.test("a saved external reference appears without claiming to be connected", async () => {
  const { list, listReads } = fixture();
  try {
    const pending = list.refresh();
    await Promise.resolve();
    listReads[0].resolve([{
      id: "external",
      name: "External",
      methods: [{ kind: "external", id: "native", label: "Native sign-in" }],
      connections: [{
        kind: "credential",
        id: "reference",
        label: "Native sign-in",
        method: "native",
        needsAuth: true,
      }],
    }]);
    await pending;
    const row = list.snapshot()?.visible[0];
    assertEquals(row?.connectionLabel, "Sign-in needed");
    assertEquals(row?.connected, false);
  } finally {
    list.dispose();
  }
});

Deno.test("external provider view offers sign-in until the source is usable", () => {
  const method = {
    kind: "external",
    id: "native",
    label: "Native",
    source: {
      description: "Uses Native",
      state: "sign-in-needed",
      signIn: true,
    },
  } as const;
  const integration: ProviderIntegration = {
    id: "external",
    name: "External",
    methods: [method],
    connections: [{
      kind: "credential",
      id: "ref",
      label: "Native",
      method: "external",
      needsAuth: true,
    }],
  };
  assertEquals(externalProviderView(method, integration).action, "Sign in");
  assertEquals(
    externalProviderView(method, integration, {
      id: "1",
      instance: "other",
      token: "test",
    }).action,
    undefined,
  );
  const signed = externalProviderView({
    ...method,
    source: { ...method.source, state: "signed-in" },
  }, integration);
  assertEquals(signed.label, "Signed in");
  assertEquals(signed.complete, true);
});

Deno.test("statusPollRetryDelay retries transient errors until expiry or terminal attempt loss", () => {
  const attempt = {
    kind: "oauth",
    url: "https://example.test/auth",
    instructions: "Sign in",
    mode: "auto",
    expires: 10_000,
  } as const;
  assertEquals(
    statusPollRetryDelay(new Error("network blip"), attempt, 5_000),
    1_500,
  );
  assertEquals(
    statusPollRetryDelay(
      new RequestFailure({
        code: "transport.unavailable",
        retry: "same-intent",
        diagnosticID: "blip",
      }),
      attempt,
      9_999,
    ),
    1_500,
  );
  assertEquals(
    statusPollRetryDelay(new Error("network blip"), attempt, 10_000),
    undefined,
  );
  assertEquals(
    statusPollRetryDelay(
      new RequestFailure({
        code: "providers.attempt",
        retry: "new-intent",
        diagnosticID: "gone",
      }),
      attempt,
      5_000,
    ),
    undefined,
  );
});

Deno.test("OAuth status polling retries transient failures without cancelling the server attempt", async () => {
  const rpc = new Rpc(() => {});
  let statusCalls = 0;
  let cancelCalls = 0;
  const completed = Promise.withResolvers<void>();
  const reports: OperationReport[] = [];
  const info = {
    kind: "oauth",
    url:
      "https://example.test/auth?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb",
    instructions: "Sign in",
    mode: "auto",
    paste: true,
    expires: Date.now() + 60_000,
  } as const;
  Object.assign(rpc, {
    start(method: string) {
      if (method === "providers.start") {
        return {
          result: Promise.resolve({ id: "attempt-1", info }),
          release() {},
        };
      }
      return { result: Promise.resolve(null), release() {} };
    },
    call(method: string) {
      if (method === "providers.cancel") {
        cancelCalls++;
        return Promise.resolve(null);
      }
      if (method === "providers.status") {
        statusCalls++;
        if (statusCalls === 1) {
          return Promise.reject(
            new RequestFailure({
              code: "transport.unavailable",
              retry: "same-intent",
              diagnosticID: "transient-status-1",
            }),
          );
        }
        return Promise.resolve("complete");
      }
      return Promise.resolve(null);
    },
  });
  const controls = createProviderControls(
    rpc,
    createState,
    { instance: "host" },
    {
      report: (report) => {
        reports.push(report);
      },
    },
  );
  const signIn = controls.signIn(
    { integrationID: "openai" },
    () => completed.resolve(),
    "OpenAI",
  );
  try {
    await signIn.connect({
      kind: "oauth",
      integrationID: "openai",
      methodID: "browser",
    });
    await Promise.resolve();
    assertEquals(statusCalls, 1);
    assertEquals(cancelCalls, 0);
    assertEquals(signIn.state.phase, "waiting");
    assertEquals(signIn.state.attempt, info);
    assertEquals(reports.length, 0);
    await completed.promise;
    assertEquals(statusCalls, 2);
    assertEquals(cancelCalls, 0);
    assertEquals(signIn.state.phase, "complete");
    assertEquals(signIn.state.attempt, undefined);
    assertEquals(reports.length, 0);
  } finally {
    signIn.dispose();
  }
});

Deno.test("OAuth status polling marks the attempt expired when a transient error hits after expiry", async () => {
  const rpc = new Rpc(() => {});
  let cancelCalls = 0;
  const reports: OperationReport[] = [];
  const settled = Promise.withResolvers<void>();
  Object.assign(rpc, {
    start(method: string) {
      if (method === "providers.start") {
        return {
          result: Promise.resolve({
            id: "attempt-expired",
            info: {
              kind: "oauth",
              url: "https://example.test/auth",
              instructions: "Sign in",
              mode: "auto",
              expires: Date.now() - 10,
            },
          }),
          release() {},
        };
      }
      return { result: Promise.resolve(null), release() {} };
    },
    call(method: string) {
      if (method === "providers.cancel") {
        cancelCalls++;
        return Promise.resolve(null);
      }
      if (method === "providers.status") {
        return Promise.reject(new Error("offline"));
      }
      return Promise.resolve(null);
    },
  });
  const controls = createProviderControls(
    rpc,
    createState,
    { instance: "host" },
    {
      report: (report) => {
        reports.push(report);
        settled.resolve();
      },
    },
  );
  const signIn = controls.signIn(
    { integrationID: "openai" },
    () => {},
    "OpenAI",
  );
  try {
    await signIn.connect({
      kind: "oauth",
      integrationID: "openai",
      methodID: "browser",
    });
    await settled.promise;
    assertEquals(cancelCalls, 0);
    assertEquals(signIn.state.phase, "expired");
    assertEquals(signIn.state.attempt, undefined);
    assertEquals(reports.length, 1);
  } finally {
    signIn.dispose();
  }
});

Deno.test("guided terminal sign-in polls providers.guided, optimistically marks submitting, and reveals interactive on failure", async () => {
  const terminal = { id: "guided-1", instance: "test", token: "tok-g" };
  const authUrl = "https://auth.example.test/oauth/authorize?state=client-test";
  let statusResult: "pending" | "complete" | "failed" = "pending";
  let guidedResponse: SignInGuidedState | "throw" = {
    kind: "ready",
    url: authUrl,
    inputKind: "code",
  };
  const guidedCalls: unknown[] = [];
  const completeCalls: unknown[] = [];
  let attemptSeq = 0;
  let onChanged = () => {};
  const rpc = new Rpc(() => {});
  Object.assign(rpc, {
    start(method: string) {
      if (method === "providers.start") {
        attemptSeq++;
        return {
          result: Promise.resolve({
            id: `guided-attempt-${attemptSeq}`,
            info: { kind: "terminal", terminal, guided: true },
          }),
          release() {},
        };
      }
      return { result: Promise.resolve(null), release() {} };
    },
    call(method: string, params: unknown) {
      if (method === "providers.status") {
        return Promise.resolve(statusResult);
      }
      if (method === "providers.guided") {
        guidedCalls.push(params);
        if (guidedResponse === "throw") {
          return Promise.reject(new Error("transient"));
        }
        return Promise.resolve(guidedResponse);
      }
      if (method === "providers.complete") {
        completeCalls.push(params);
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    },
  });
  const controls = createProviderControls(
    rpc,
    createState,
    { instance: "test" },
    { externalTools: true },
  );
  const signIn = controls.signIn(
    { integrationID: "fixture-agent" },
    () => onChanged(),
    "Fixture Agent",
  );
  try {
    // First attempt: starting -> ready -> optimistic submitting -> complete.
    const completed = Promise.withResolvers<void>();
    onChanged = () => {
      if (signIn.state.phase === "complete") completed.resolve();
    };
    await signIn.connect({ kind: "tool", toolID: "fixture-tool" });
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(signIn.state.phase, "waiting");
    assertEquals(signIn.state.guided, {
      kind: "ready",
      url: authUrl,
      inputKind: "code",
    });
    assertEquals(guidedCalls, [{ id: "guided-attempt-1" }]);

    // Complete optimistically transitions guided to submitting.
    await signIn.complete("my-code");
    assertEquals(completeCalls, [{ id: "guided-attempt-1", code: "my-code" }]);
    assertEquals(signIn.state.guided, {
      kind: "submitting",
      url: authUrl,
      inputKind: "code",
    });

    // Transient guided error does not disturb state; completion clears guided.
    guidedResponse = "throw";
    statusResult = "complete";
    await completed.promise;
    assertEquals(signIn.state.phase, "complete");
    assertEquals(signIn.state.guided, undefined);

    // Second attempt: failure reveals terminal by setting guided to interactive.
    const failed = Promise.withResolvers<void>();
    onChanged = () => {
      if (signIn.state.phase === "failed") failed.resolve();
    };
    statusResult = "failed";
    guidedResponse = { kind: "starting" };
    await signIn.connect({ kind: "tool", toolID: "fixture-tool" });
    await failed.promise;
    assertEquals(signIn.state.phase, "failed");
    assertEquals(signIn.state.guided, { kind: "interactive" });
  } finally {
    signIn.dispose();
  }
});
