// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { ProviderIntegration, ProviderQuotaSnapshot } from "@otk/protocol";
import { acquireProviderInventory } from "../server-providers.ts";
import { createProviderControls } from "../providers.ts";
import type { Rpc } from "../rpc.ts";
import {
  createOwnerDetails,
  ownerAuthLabel,
  type OwnerProviderInventory,
  projectOwnerDetails,
  quotaResetLabel,
} from "../owner-details.ts";

const owner = {
  kind: "container-default" as const,
  name: "Workspace",
  instance: "container",
  generation: 1,
  count: 2,
  source: "From program Workspace",
};
const integrations: ProviderIntegration[] = [
  { id: "unconfigured", name: "Available", methods: [], connections: [] },
  {
    id: "openai",
    name: "OpenAI",
    methods: [],
    connections: [{
      kind: "credential",
      id: "account-1",
      label: "OpenAI",
      method: "oauth",
      needsAuth: false,
      account: { email: "a@example.test", plan: "pro", org: "Org" },
    }, {
      kind: "credential",
      id: "account-2",
      label: "Second account",
      method: "key",
      needsAuth: true,
    }],
  },
];
function quota(observedAt: number): ProviderQuotaSnapshot {
  return {
    observedAt,
    entries: [{
      providerID: "openai",
      label: "OpenAI",
      state: "ready",
      windows: [{
        id: "primary",
        label: "Primary",
        usedPercent: 86,
        resetsAt: observedAt + 8_100_000,
      }],
      budgets: [{
        id: "budget",
        label: "Budget",
        spent: .002,
        limit: 10,
        currency: "USD",
      }],
    }],
  };
}
function inventory(onRelease: () => void): OwnerProviderInventory {
  const choices = integrations.map((integration) => ({
    integration,
    otherAccounts: [],
    connected: integration.id === "openai",
    connectionLabel: "Connected",
  }));
  const value = { choices, visible: choices.slice(1), empty: false };
  return {
    list: {
      state: { tag: "ready", value },
      snapshot: () => value,
      refresh: () => Promise.resolve(),
      dispose() {},
    },
    tools: {
      state: { rows: [] },
      refresh: () => Promise.resolve(),
      dispose() {},
    },
    changed: () => Promise.resolve(),
    release: onRelease,
  };
}
async function settleOwnerDetails(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
Deno.test("owner projection combines accounts, auth, tools, normalized quotas and compact available providers", () => {
  const view = projectOwnerDetails({
    owner,
    integrations,
    tools: [{
      id: "external-tool",
      name: "CLI",
      source: {
        description: "CLI",
        state: "signed-in",
        account: { email: "cli@example.test" },
      },
    }],
    quota: quota(1000),
    now: 1000,
  });
  assertEquals(view.providers.map((row) => row.id), [
    "tool:external-tool",
    "openai",
  ]);
  assertEquals(view.available.map((row) => row.id), ["unconfigured"]);
  assertEquals(view.availableLabel, "1 available provider");
  assertEquals(view.sessions, "2 sessions");
  assertEquals(view.source, "From program Workspace");
  assertEquals(
    view.providers[1].accounts[0].identity,
    "a@example.test · pro · Org",
  );
  assertEquals(view.providers[1].accounts[0].auth, "OAuth");
  assertEquals(view.providers[1].accounts[1].status, "Needs sign-in");
  assertEquals(view.providers[1].windows[0].tone, "warning");
  assertEquals(view.providers[1].windows[0].reset, "Resets in 2h 15m");
  assertEquals(view.providers[1].budgets[0].amount, "<$0.01 / $10.00");
  assertEquals(view.updated, "Updated just now");
  assertEquals(quotaResetLabel(0, 1000), "Reset due");
  assertEquals(quotaResetLabel(undefined, 1000), undefined);
  assertEquals(
    ownerAuthLabel({ kind: "environment", label: "Env", needsAuth: false }),
    "Env",
  );
  for (
    const [state, note] of [
      ["expired", "Sign in required - token expired"],
      ["stale", "Stale - usage unavailable"],
      ["unavailable", "Usage unavailable"],
      ["unsupported", "Usage not supported"],
    ] as const
  ) {
    const snapshot = quota(1000);
    const result = projectOwnerDetails({
      owner,
      integrations,
      tools: [],
      quota: { ...snapshot, entries: [{ ...snapshot.entries[0], state }] },
    });
    assertEquals(result.providers[0].quotaNote, note);
  }
  assertEquals(
    projectOwnerDetails({
      owner,
      integrations: [],
      tools: [],
      loadingProviders: true,
    }).providersEmpty,
    false,
  );
  const external = projectOwnerDetails({
    owner,
    integrations: [{
      id: "external-provider",
      name: "External provider",
      methods: [{
        kind: "external",
        id: "login",
        label: "External login",
        source: {
          description: "CLI",
          state: "checking",
          toolID: "external-tool",
        },
      }],
      connections: [],
    }],
    tools: [{
      id: "external-tool",
      name: "CLI",
      source: {
        description: "CLI",
        state: "signed-in",
        account: { email: "signed-in@example.test" },
      },
    }],
    quota: {
      observedAt: 1,
      entries: [{
        providerID: "other-provider",
        label: "Other quota",
        state: "ready",
        windows: [{ id: "window", label: "Window", usedPercent: 97 }],
      }],
    },
  });
  assertEquals(external.providers.length, 1);
  assertEquals(
    external.providers[0].accounts[0].identity,
    "signed-in@example.test",
  );
  assertEquals(external.providers[0].status, "Not connected");
  assertEquals(external.otherQuotas[0].status, "Quota readout");
  assertEquals(external.otherQuotas[0].windows[0].tone, "danger");
});
Deno.test("owner details load only on demand, join refresh and ignore late instance/generation responses", async () => {
  const requests: Array<
    {
      instance?: string;
      generation?: number;
      refresh: boolean;
      signal: AbortSignal;
      result: ReturnType<typeof Promise.withResolvers<ProviderQuotaSnapshot>>;
    }
  > = [];
  let acquired = 0, released = 0;
  const details = createOwnerDetails({
    acquire() {
      acquired++;
      return inventory(() => released++);
    },
    usage(target, refresh, signal) {
      const result = Promise.withResolvers<ProviderQuotaSnapshot>();
      requests.push({
        instance: target.instance,
        generation: target.generation,
        refresh,
        signal,
        result,
      });
      return result.promise;
    },
    now: () => 1000,
  });
  details.update(owner, "scope");
  assertEquals(acquired, 0);
  assertEquals(requests.length, 0);
  details.open();
  await Promise.resolve();
  assertEquals(acquired, 1);
  const first = details.refresh();
  assertStrictEquals(details.refresh(), first);
  details.update({ ...owner, instance: "other", generation: 2 }, "new-scope");
  await Promise.resolve();
  assertEquals(requests.length, 2);
  assert(requests[0].signal.aborted);
  requests[0].result.resolve(quota(1));
  await first;
  assertEquals(details.view()?.observedAt, undefined);
  requests[1].result.resolve(quota(2));
  await settleOwnerDetails();
  assertEquals(details.view()?.observedAt, 2);
  details.update({ ...owner, instance: "other", generation: 3 }, "third-scope");
  await Promise.resolve();
  requests[2].result.resolve(quota(3));
  await settleOwnerDetails();
  assertEquals(details.view()?.observedAt, 3);
  const refresh = details.refresh();
  await Promise.resolve();
  assertEquals(requests[3].refresh, true);
  requests[3].result.reject(new Error("secret transport text"));
  await refresh;
  assertEquals(details.view()?.error, "Usage unavailable");
  details.close();
  assertEquals(released, 3);
  const before = requests.length;
  details.update(owner, "scope");
  await details.refresh();
  assertEquals(requests.length, before);
  details.dispose();
});

Deno.test("many refresh callers await one forced inventory and quota successor behind ordinary acquisition", async () => {
  const ordinary = Promise.withResolvers<ProviderQuotaSnapshot>();
  const fresh = Promise.withResolvers<ProviderQuotaSnapshot>();
  const forcedStarted = Promise.withResolvers<void>();
  let reads = 0, changed = 0;
  const details = createOwnerDetails({
    acquire() {
      return {
        ...inventory(() => {}),
        changed() {
          changed++;
          return Promise.resolve();
        },
      };
    },
    usage(_owner, refresh) {
      reads++;
      if (!refresh) return ordinary.promise;
      forcedStarted.resolve();
      return fresh.promise;
    },
  });
  details.update(owner);
  details.open();
  const pending = details.refresh();
  for (let i = 0; i < 5; i++) assertStrictEquals(details.refresh(), pending);
  let settled = false;
  void pending.then(() => settled = true);
  ordinary.resolve(quota(1));
  await forcedStarted.promise;
  assertEquals(reads, 2);
  assertEquals(changed, 1);
  assertEquals(settled, false);
  assertEquals(details.view()?.loadingQuota, true);
  assertEquals(details.view()?.observedAt, 1);
  assertStrictEquals(details.refresh(), pending);
  fresh.resolve(quota(2));
  await pending;
  assertEquals(details.view()?.observedAt, 2);
  assertEquals(details.view()?.loadingQuota, false);
  assertEquals(reads, 2);
  assertEquals(changed, 1);
  details.dispose();
});

Deno.test("requested forced successor survives ordinary failure but never scope retirement", async () => {
  for (const retirement of ["none", "close", "switch", "dispose"] as const) {
    const ordinary = Promise.withResolvers<ProviderQuotaSnapshot>();
    const reads: boolean[] = [];
    const signals: AbortSignal[] = [];
    let changed = 0;
    const details = createOwnerDetails({
      acquire: () => ({
        ...inventory(() => {}),
        changed() {
          changed++;
          return Promise.resolve();
        },
      }),
      usage(_owner, refresh, signal) {
        reads.push(refresh);
        signals.push(signal);
        return reads.length === 1
          ? ordinary.promise
          : Promise.resolve(quota(2));
      },
    });
    details.update(owner);
    details.open();
    await Promise.resolve();
    const pending = details.refresh();
    if (retirement === "close") details.close();
    if (retirement === "dispose") details.dispose();
    if (retirement === "switch") {
      details.update({ ...owner, instance: "other" });
    }
    ordinary.reject(new Error("ordinary failed"));
    await pending;
    await settleOwnerDetails();
    if (retirement === "none") {
      assertEquals(reads, [false, true]);
      assertEquals(changed, 1);
      assertEquals(details.view()?.observedAt, 2);
      assertEquals(details.view()?.error, undefined);
    } else {
      assert(signals[0].aborted);
      assertEquals(reads, retirement === "switch" ? [false, false] : [false]);
      assertEquals(changed, 0);
    }
    details.dispose();
  }
});

Deno.test("retiring an active forced successor fences its publication and further reads", async () => {
  for (const retirement of ["close", "switch", "dispose"] as const) {
    const ordinary = Promise.withResolvers<ProviderQuotaSnapshot>();
    const fresh = Promise.withResolvers<ProviderQuotaSnapshot>();
    const started = Promise.withResolvers<AbortSignal>();
    const reads: boolean[] = [];
    const details = createOwnerDetails({
      acquire: () => inventory(() => {}),
      usage(_owner, refresh, signal) {
        reads.push(refresh);
        if (reads.length === 1) return ordinary.promise;
        if (!refresh) return Promise.resolve(quota(3));
        started.resolve(signal);
        return fresh.promise;
      },
    });
    details.update(owner);
    details.open();
    const pending = details.refresh();
    ordinary.resolve(quota(1));
    const signal = await started.promise;
    assertStrictEquals(details.refresh(), pending);
    if (retirement === "close") details.close();
    if (retirement === "dispose") details.dispose();
    if (retirement === "switch") {
      details.update({ ...owner, instance: "other" });
    }
    fresh.resolve(quota(2));
    await pending;
    await settleOwnerDetails();
    assert(signal.aborted);
    assert(details.view()?.observedAt !== 2);
    assertEquals(
      reads,
      retirement === "switch" ? [false, true, false] : [false, true],
    );
    details.dispose();
  }
});

Deno.test("opened owner labels advance with the injected clock without further acquisition", async () => {
  let now = 1000, reads = 0, acquired = 0, changed = 0;
  const value = quota(now);
  value.entries[0].windows[0].resetsAt = now + 60_000;
  const details = createOwnerDetails({
    now: () => now,
    acquire() {
      acquired++;
      return {
        ...inventory(() => {}),
        changed() {
          changed++;
          return Promise.resolve();
        },
      };
    },
    usage() {
      reads++;
      return Promise.resolve(value);
    },
  });
  details.update(owner);
  await details.refresh();
  assertEquals(reads, 0);
  details.open();
  await settleOwnerDetails();
  const initial = details.view()!;
  assertEquals(initial.providers[0].windows[0].reset, "Resets in 1m");
  assertEquals(initial.updated, "Updated just now");
  now += 120_000;
  const advanced = details.view()!;
  assertEquals(advanced.providers[0].windows[0].reset, "Reset due");
  assertEquals(advanced.updated, "Updated 2 minutes ago");
  assertEquals([reads, acquired, changed], [1, 1, 0]);
  details.dispose();
});

Deno.test("owner details borrow one watched inventory and reject late provider lists across generations", async () => {
  const lists: Array<
    ReturnType<typeof Promise.withResolvers<ProviderIntegration[]>>
  > = [];
  let watches = 0;
  const rpc = {
    start() {
      watches++;
      return { result: Promise.resolve(null), release() {} };
    },
    call(method: string) {
      if (method === "providers.list") {
        const read = Promise.withResolvers<ProviderIntegration[]>();
        lists.push(read);
        return read.promise;
      }
      return Promise.resolve([]);
    },
  } as unknown as Rpc;
  const controls = createProviderControls(rpc, undefined, {
    instance: "container",
  });
  const existing = acquireProviderInventory(
    "fixture-sidecar",
    "generation-1",
    controls,
    undefined,
    () => () => {},
  );
  const details = createOwnerDetails({
    acquire(value) {
      return acquireProviderInventory(
        "fixture-sidecar",
        `generation-${value.generation}`,
        controls,
        undefined,
        () => () => {},
      );
    },
    usage: () => Promise.resolve({ observedAt: 1, entries: [] }),
  });
  details.update(owner);
  details.open();
  // Let the existing watch registration admit its one list read.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assertEquals(lists.length, 1);
  assertEquals(watches, 1);
  existing.release();
  details.update({ ...owner, generation: 2 });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assertEquals(lists.length, 2);
  lists[0].resolve(integrations);
  lists[1].resolve([{
    id: "new",
    name: "New",
    methods: [],
    connections: [{ kind: "environment", label: "Env", needsAuth: false }],
  }]);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assertEquals(details.view()?.providers.map((row) => row.id), ["new"]);
  details.dispose();
});
