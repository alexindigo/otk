// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  createProviderQuotaCache,
  DEFAULT_QUOTA_CACHE_TTL_MS,
  registerProviders,
  retainStaleProviderQuotas,
} from "../../../core/features/providers.ts";
import type {
  ProviderAttemptState,
  ProviderQuotaSnapshot,
  ProvidersCapability,
} from "@otk/protocol";
import type { HarnessSink } from "@otk/harness";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import type {
  SignInExitOutcome,
  TerminalHost,
} from "../../../core/terminals/host.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";

function ready(now: number): ProviderQuotaSnapshot {
  return {
    observedAt: now,
    entries: [{
      providerID: "openai",
      label: "OpenAI",
      state: "ready",
      observedAt: now,
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 42 }],
    }],
  };
}
Deno.test("quota cache shares in-flight refreshes, uses five-minute TTL and retains stale facts", async () => {
  let now = 100, reads = 0;
  const cache = createProviderQuotaCache(() => now);
  const load = () => {
    reads++;
    return Promise.resolve(ready(now));
  };
  const a = cache.read("container", "generation", false, load);
  assertStrictEquals(cache.read("container", "generation", true, load), a);
  await a;
  assertEquals(reads, 1);
  now += DEFAULT_QUOTA_CACHE_TTL_MS - 1;
  assertEquals(
    (await cache.read("container", "generation", false, load)).observedAt,
    100,
  );
  assertEquals(reads, 1);
  now++;
  await cache.read("container", "generation", false, load);
  assertEquals(reads, 2);
  const stale = await cache.read(
    "container",
    "generation",
    true,
    () => Promise.reject(new Error("Authorization: secret")),
  );
  assertEquals(stale.entries[0].state, "stale");
  assertEquals(stale.entries[0].windows[0].usedPercent, 42);
  assertEquals(stale.entries[0].observedAt, now);
  assertEquals(JSON.stringify(stale).includes("secret"), false);
  assertEquals(
    retainStaleProviderQuotas({
      observedAt: now,
      entries: [{
        providerID: "openai",
        label: "OpenAI",
        state: "expired",
        windows: [],
      }],
    }, ready(1)).entries[0].state,
    "expired",
  );
});
Deno.test("quota cache generation replacement cancels old authority and isolates instances", async () => {
  const cache = createProviderQuotaCache(() => 1);
  const held = Promise.withResolvers<ProviderQuotaSnapshot>();
  let signal: AbortSignal | undefined;
  const old = cache.read("a", "old", false, (active) => {
    signal = active;
    return held.promise;
  });
  await Promise.resolve();
  const next = await cache.read(
    "a",
    "new",
    false,
    () => Promise.resolve(ready(2)),
  );
  assertEquals(signal?.aborted, true);
  held.resolve(ready(1));
  await assertRejects(() => old);
  assertEquals(next.observedAt, 2);
  assertEquals(
    (await cache.read("b", "new", false, () => Promise.resolve(ready(3))))
      .observedAt,
    3,
  );
  cache.invalidate("a");
  assertEquals(
    (await cache.read("a", "new", false, () => Promise.resolve(ready(4))))
      .observedAt,
    4,
  );
  cache.invalidate();
});

async function quotaRpcFixture() {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const state = {
    reads: { host: 0, dev: 0 },
    mutationFails: false,
    usageFails: false,
    immediate: false,
    status: "pending" as ProviderAttemptState,
    terminalExit: Promise.withResolvers<SignInExitOutcome>(),
  };
  const harness = (instance: "host" | "dev") => {
    const providers: ProvidersCapability = {
      list: () => Promise.resolve([]),
      observe: () => () => {},
      account: () =>
        state.mutationFails
          ? Promise.reject(new Error("rejected"))
          : Promise.resolve(),
      start: () => {
        if (state.mutationFails) return Promise.reject(new Error("rejected"));
        if (state.immediate) return Promise.resolve(null);
        return Promise.resolve({
          signal: new AbortController().signal,
          info: {
            kind: "oauth" as const,
            mode: "code" as const,
            url: "https://fixture.invalid/",
            instructions: "",
            expires: Date.now() + 60_000,
          },
          status: () => Promise.resolve(state.status),
          complete: () =>
            state.mutationFails
              ? Promise.reject(new Error("rejected"))
              : Promise.resolve(),
          cancel: () => Promise.resolve(),
        });
      },
      usage() {
        const snapshot = ready(++state.reads[instance]);
        if (state.usageFails) {
          snapshot.entries = [{
            providerID: "openai",
            label: "OpenAI",
            state: "unavailable",
            windows: [],
          }];
        }
        return Promise.resolve(snapshot);
      },
    };
    return stub({
      providers,
      externalTools: {
        list: () => [],
        refresh() {},
        launch: () => ({ argv: ["fixture-cli"], cwd: "/fixture" }),
        verify: () => Promise.resolve("signed-in"),
        signOut: () =>
          state.mutationFails
            ? Promise.reject(new Error("rejected"))
            : Promise.resolve(),
      },
    });
  };
  const host = harness("host");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const dev = instances.add({ id: "dev", kind: "stub" }, harness("dev"));
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  const terminals = {
    prepareSignIn(instance: string) {
      return Promise.resolve(() =>
        Promise.resolve({
          terminal: { id: "terminal", instance, token: "fixture" },
          observe: () => state.terminalExit.promise,
          close: () => Promise.resolve(),
        })
      );
    },
  } as unknown as TerminalHost;
  const source = registerProviders(rpc, host, terminals);
  const cleanups: (() => void)[] = [];
  const request = {
    id: "fixture",
    signal: new AbortController().signal,
    defer: (cleanup: () => void) => {
      cleanups.push(cleanup);
    },
  };
  for (const owner of [instances.default, dev]) {
    await owner.start({} as HarnessSink);
    owner.connectionState = "connected";
  }
  return {
    rpc,
    state,
    request,
    usage: (instance = "dev", refresh = false) =>
      rpc.dispatch("providers.usage", { instance, refresh }) as Promise<
        ProviderQuotaSnapshot
      >,
    async close() {
      for (const cleanup of cleanups) cleanup();
      source.close?.();
      await dev.stop();
      await instances.default.stop();
      await db.close();
    },
  };
}

test("RPC successful credential changes retire only their instance quotas, including stale fallback authority", async () => {
  const f = await quotaRpcFixture();
  try {
    for (
      const kind of [
        "activate",
        "remove",
        "rename",
        "signOut",
        "immediate",
      ] as const
    ) {
      f.state.usageFails = false;
      const prior = await f.usage("dev", true);
      const other = await f.usage("host");
      f.state.mutationFails = true;
      const mutate = () => {
        if (kind === "signOut") {
          return f.rpc.dispatch("providers.tool.signOut", {
            instance: "dev",
            toolID: "tool",
          });
        }
        if (kind === "immediate") {
          f.state.immediate = true;
          return f.rpc.dispatch("providers.start", {
            instance: "dev",
            integrationID: "openai",
            kind: "key",
            key: "fixture",
          }, f.request);
        }
        return f.rpc.dispatch("providers.account", {
          instance: "dev",
          integrationID: "openai",
          connectionID: "account",
          kind,
          ...(kind === "rename" ? { label: "Renamed" } : {}),
        });
      };
      await assertRejects(mutate);
      assertEquals(await f.usage(), prior);
      f.state.mutationFails = false;
      await mutate();
      assertEquals(await f.usage("host"), other);
      f.state.usageFails = true;
      const fresh = await f.usage();
      assertEquals(fresh.observedAt, prior.observedAt + 1);
      assertEquals(fresh.entries[0].state, "unavailable");
      assertEquals(fresh.entries[0].windows, []);
      assertEquals(await f.usage("host"), other);
    }
  } finally {
    await f.close();
  }
});

test("RPC pending and failed sign-ins retain quotas; successful status and code exchanges invalidate them", async () => {
  const f = await quotaRpcFixture();
  const start = () =>
    f.rpc.dispatch("providers.start", {
      instance: "dev",
      integrationID: "openai",
      kind: "oauth",
      methodID: "code",
    }, f.request) as Promise<{ id: string }>;
  try {
    const prior = await f.usage();
    const other = await f.usage("host");
    const attempt = await start();
    assertEquals(await f.usage(), prior);
    assertEquals(await f.rpc.dispatch("providers.status", attempt), "pending");
    assertEquals(await f.usage(), prior);
    f.state.mutationFails = true;
    await assertRejects(() =>
      f.rpc.dispatch("providers.complete", { ...attempt, code: "fixture" })
    );
    assertEquals(await f.usage(), prior);
    f.state.mutationFails = false;
    await f.rpc.dispatch("providers.complete", { ...attempt, code: "fixture" });
    assertEquals((await f.usage()).observedAt, 2);
    f.state.status = "complete";
    assertEquals(await f.rpc.dispatch("providers.status", attempt), "complete");
    assertEquals((await f.usage()).observedAt, 3);
    f.state.status = "failed";
    const failed = await start();
    assertEquals(await f.rpc.dispatch("providers.status", failed), "failed");
    assertEquals((await f.usage()).observedAt, 3);
    assertEquals(await f.usage("host"), other);
  } finally {
    await f.close();
  }
});

test("RPC terminal tool sign-in completion invalidates quotas without sign-in history", async () => {
  const f = await quotaRpcFixture();
  try {
    const prior = await f.usage();
    const other = await f.usage("host");
    const attempt = await f.rpc.dispatch("providers.start", {
      instance: "dev",
      kind: "tool",
      toolID: "tool",
    }, f.request) as { id: string };
    assertEquals(await f.rpc.dispatch("providers.status", attempt), "pending");
    assertEquals(await f.usage(), prior);
    f.state.terminalExit.resolve({ reason: "exited", exitCode: 0 });
    for (let i = 0; i < 12; i++) await Promise.resolve();
    assertEquals(await f.rpc.dispatch("providers.status", attempt), "complete");
    assertEquals((await f.usage()).observedAt, 2);
    assertEquals(await f.usage("host"), other);
  } finally {
    await f.close();
  }
});
