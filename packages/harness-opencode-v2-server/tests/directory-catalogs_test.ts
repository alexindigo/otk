// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { catalogKinds } from "../catalog-facts.ts";
import type {
  CatalogReadOptions,
  CatalogReadPort,
  NativeCatalogReads,
} from "../catalog-facts.ts";
import {
  DirectoryCatalogs,
  shouldPublishCatalogKind,
} from "../directory-catalogs.ts";

Deno.test("only contract catalog kinds reach the native owner", function testCatalogKinds() {
  assertEquals(catalogKinds(["models", "example.choices", "agents"]), [
    "models",
    "agents",
  ]);
});

Deno.test("shouldPublishCatalogKind publishes subscriber-demanded files without leaking one-shot reads", () => {
  assertEquals(
    shouldPublishCatalogKind("models", {
      fileObservers: 0,
      subscriptions: 0,
      subscriberDemanded: false,
    }),
    true,
  );
  assertEquals(
    shouldPublishCatalogKind("files", {
      fileObservers: 0,
      subscriptions: 1,
      subscriberDemanded: false,
    }),
    false,
  );
  assertEquals(
    shouldPublishCatalogKind("files", {
      fileObservers: 0,
      subscriptions: 1,
      subscriberDemanded: true,
    }),
    true,
  );
  assertEquals(
    shouldPublishCatalogKind("files", {
      fileObservers: 1,
      subscriptions: 0,
      subscriberDemanded: false,
    }),
    true,
  );
});

Deno.test("catalog demand: subscription is passive, warm-up is non-idle background and consumer promotes one lifetime", async () => {
  const calls: { kind: string; options: CatalogReadOptions }[] = [];
  const started = Promise.withResolvers<void>();
  let joined = false;
  const reads: CatalogReadPort = {
    async read<K extends keyof NativeCatalogReads>(
      kind: K,
      _input: NativeCatalogReads[K]["input"],
      options: CatalogReadOptions,
    ): Promise<NativeCatalogReads[K]["result"]> {
      calls.push({ kind, options });
      if (calls.length === 1) {
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => {
            // Native cancellation cleanup completes before the promoted exchange.
            joined = true;
            resolve();
          }, { once: true })
        );
        options.signal!.throwIfAborted();
      }
      assertEquals(joined, true);
      return {
        providers: [],
        defaultState: "unknown",
      } as NativeCatalogReads[K]["result"];
    },
    release() {},
  };
  const owner = new DirectoryCatalogs(reads, { pending: 100 });
  const lease = owner.acquire("/fixture");
  try {
    assertEquals(calls.length, 0);
    const warm = lease.get("models", undefined, "warm");
    void warm.catch(() => {}); // Preserve the assertion if final cleanup cancels the held read.
    await started.promise;
    assertEquals(calls[0].options.priority, "background");
    assertEquals(calls[0].options.optional, undefined);
    const consumer = lease.get("models");
    assertEquals(await warm, await consumer);
    assertEquals(calls.map((call) => call.options.priority), [
      "background",
      "user",
    ]);
    await lease.get("models");
    assertEquals(calls.length, 2);
  } finally {
    lease.release();
    await owner.stop();
  }
});

Deno.test("catalog demand: kind refresh and invalidation do not bootstrap unused catalogs", async () => {
  const calls: string[] = [];
  const owner = new DirectoryCatalogs({
    read<K extends keyof NativeCatalogReads>(
      kind: K,
    ): Promise<NativeCatalogReads[K]["result"]> {
      calls.push(kind);
      return Promise.resolve([] as unknown as NativeCatalogReads[K]["result"]);
    },
    release() {},
  }, { pending: 100 });
  const lease = owner.acquire("/fixture");
  try {
    owner.invalidate("/fixture");
    assertEquals(calls, []);
    await lease.get("agents", undefined, "warm");
    await lease.get("commands", undefined, "warm");
    await lease.refresh(undefined, ["agents"]);
    assertEquals(calls, [
      "catalog.agents",
      "catalog.commands",
      "catalog.agents",
    ]);
    owner.reset();
    await lease.get("agents", undefined, "warm");
    await lease.get("commands", undefined, "warm");
    assertEquals(calls.slice(3).sort(), ["catalog.agents", "catalog.commands"]);
  } finally {
    lease.release();
    await owner.stop();
  }
});

Deno.test("a fulfilled demand leaves every kind ready for its subscriber, also when it was invalidated meanwhile", async () => {
  const kinds = ["models", "agents", "commands", "skills", "files"] as const;
  let reads = 0;
  const owner = new DirectoryCatalogs({
    read<K extends keyof NativeCatalogReads>(
      kind: K,
    ): Promise<NativeCatalogReads[K]["result"]> {
      // The first round's values are already out of date when they arrive.
      if (++reads <= kinds.length) owner.invalidate("/project");
      const value = kind === "catalog.files"
        ? { physical: "/project", items: [] }
        : [];
      return Promise.resolve(
        value as unknown as NativeCatalogReads[K]["result"],
      );
    },
    release() {},
  }, { pending: 128 });
  const lease = owner.acquire("/project", true);
  try {
    for (const intent of ["warm", "consumer"] as const) {
      await owner.demand("/project", { kinds: [...kinds], intent });
      const { values } = lease.snapshot();
      assertEquals(
        kinds.map((kind) => values[kind]?.state),
        kinds.map(() => "ready" as const),
      );
    }
    assertEquals(reads > kinds.length, true);
  } finally {
    lease.release();
    await owner.stop();
  }
});

Deno.test("catalog demand: active passive subscriber receives V2 files transitions without separate retainFiles observer", async () => {
  let failFiles = false;
  let reads = 0;
  const owner = new DirectoryCatalogs({
    read<K extends keyof NativeCatalogReads>(
      kind: K,
    ): Promise<NativeCatalogReads[K]["result"]> {
      if (kind === "catalog.files") {
        reads++;
        if (failFiles) return Promise.reject(new Error("files boom"));
        return Promise.resolve(
          {
            physical: "/fixture",
            items: [{ path: `src/file-${reads}.ts`, directory: false }],
          } as unknown as NativeCatalogReads[K]["result"],
        );
      }
      return Promise.resolve([] as unknown as NativeCatalogReads[K]["result"]);
    },
    release() {},
  }, { pending: 100 });
  const passive = owner.acquire("/fixture", true);
  const states: Array<{ state?: string; count?: number }> = [];
  const stop = passive.subscribe(() => {
    const files = passive.snapshot().values.files;
    states.push({ state: files?.state, count: files?.value?.length });
  });
  try {
    await owner.demand("/fixture", { kinds: ["files"], intent: "consumer" });
    assertEquals(passive.snapshot().values.files?.state, "ready");
    assertEquals(passive.snapshot().values.files?.value?.length, 1);
    assertEquals(
      states.some((entry) => entry.state === "ready" && entry.count === 1),
      true,
    );

    // Refreshing files on a read lease while subscriber is active also publishes.
    const countBefore = states.length;
    const refresher = owner.acquire("/fixture", false, "read");
    try {
      await refresher.refresh(undefined, ["files"]);
    } finally {
      refresher.release();
    }
    assertEquals(passive.snapshot().values.files?.state, "ready");
    assertEquals(
      passive.snapshot().values.files?.value?.[0]?.path,
      "src/file-2.ts",
    );
    assertEquals(states.length > countBefore, true);

    // Failure on subscriber demand publishes unavailable instead of leaving digesting.
    failFiles = true;
    let rejected = false;
    try {
      owner.invalidate("/fixture", ["files"]);
      await owner.demand("/fixture", { kinds: ["files"], intent: "consumer" });
    } catch {
      rejected = true;
    }
    assertEquals(rejected, true);
    assertEquals(passive.snapshot().values.files?.state, "unavailable");
  } finally {
    stop();
    passive.release();
    await owner.stop();
  }
});
