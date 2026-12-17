// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type {
  ExternalProviderSource,
  ExternalToolRow,
  ProviderIntegration,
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

Deno.test("container sign-in completes by connecting after the source reports signed in", async () => {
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
  const finishing = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<void>();
  const changes = Promise.withResolvers<void>();
  const starts: unknown[] = [];
  let signedIn = false;
  const rpc = new Rpc(() => {});
  Object.assign(rpc, {
    start(name: string, params: { signIn?: boolean }) {
      if (name !== "providers.start") {
        return { result: Promise.resolve(null), release() {} };
      }
      starts.push(params);
      if (params.signIn) {
        return {
          result: Promise.resolve({
            id: "login",
            info: { kind: "terminal", terminal },
          }),
          release() {},
        };
      }
      finishing.resolve();
      return { result: confirmed.promise, release() {} };
    },
    call(name: string) {
      return Promise.resolve(
        name !== "providers.list" ? null : [{
          ...external,
          methods: [{
            ...method,
            source: {
              ...method.source,
              state: signedIn ? "signed-in" : "sign-in-needed",
            },
          }],
        }],
      );
    },
  });
  const controls = createProviderControls(rpc, createState, {
    instance: "test",
  });
  const list = controls.list({ directory: "/work" });
  const signIn = controls.signIn(
    { directory: "/work", integrationID: external.id },
    () => {
      if (signIn.externalView(method)?.complete) changes.resolve();
    },
    external.name,
    { list, integration: external },
  );
  try {
    await list.refresh();
    signIn.external(method.id);
    const input = {
      kind: "external",
      integrationID: external.id,
      methodID: method.id,
      directory: "/work",
    } as const;
    await signIn.connect({ ...input, signIn: true });
    const scope = { ...input, instance: "test" };
    assertEquals(starts, [{ ...scope, signIn: true }]);
    signedIn = true;
    await finishing.promise;
    assertEquals(starts, [{ ...scope, signIn: true }, {
      ...scope,
      answer: undefined,
    }]);
    assertEquals(signIn.externalView(method)?.complete, false);
    confirmed.resolve();
    await changes.promise;
    assertEquals(signIn.externalView(method)?.complete, true);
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
