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
