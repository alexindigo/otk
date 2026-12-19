// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { ExternalToolRow, ProviderIntegration } from "@otk/protocol";
import {
  operationFailureNote,
  type OperationReport,
} from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";
import { createProviderControls, externalProviderView } from "../providers.ts";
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
