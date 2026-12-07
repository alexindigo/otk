// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { ProviderIntegration } from "@otk/protocol";
import {
  operationFailureNote,
  type OperationReport,
} from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";
import { createProviderControls, externalProviderView } from "../providers.ts";
import { Rpc } from "../rpc.ts";
import { createState } from "../state.ts";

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
