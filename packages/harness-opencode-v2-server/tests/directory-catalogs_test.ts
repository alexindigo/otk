// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { catalogKinds } from "../catalog-facts.ts";
import type {
  CatalogReadOptions,
  CatalogReadPort,
  NativeCatalogReads,
} from "../catalog-facts.ts";
import { DirectoryCatalogs } from "../directory-catalogs.ts";

Deno.test("only contract catalog kinds reach the native owner", function testCatalogKinds() {
  assertEquals(catalogKinds(["models", "example.choices", "agents"]), [
    "models",
    "agents",
  ]);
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
