// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  createProviderQuotaCache,
  DEFAULT_QUOTA_CACHE_TTL_MS,
  retainStaleProviderQuotas,
} from "../../../core/features/providers.ts";
import type { ProviderQuotaSnapshot } from "@otk/protocol";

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
