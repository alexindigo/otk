// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { DeliveryBackfill } from "../delivery-backfill.ts";
import type {
  DeliveryPage,
  ProviderReadKinds,
  ProviderReadPort,
} from "../provider-reads.ts";

type ScanInput = ProviderReadKinds["supervision.deliveries"]["input"];

Deno.test("historical delivery chunks yield to interactive work, coalesce parent demand and join cancellation", async () => {
  let reads = 0,
    interactive = 0,
    published = 0,
    release = 0,
    finished: () => void = () => {};
  const done = new Promise<void>((resolve) => finished = resolve);
  const port: ProviderReadPort = {
    read<K extends keyof ProviderReadKinds>(
      kind: K,
      _input: ProviderReadKinds[K]["input"],
      options: Parameters<ProviderReadPort["read"]>[2],
    ) {
      assertEquals(kind, "supervision.deliveries");
      assertEquals(options.priority, "background");
      assert(!options.signal?.aborted);
      reads++;
      const updates = Array.from(
        { length: 16 },
        (_, i) => ({
          id: `tstv1-helper${(reads - 1) * 16 + i}`,
          delivered: {
            parentID: "tstv1-parent",
            receipt: `receipt${reads}-${i}`,
            terminal: 100,
          },
        }),
      );
      const page: DeliveryPage = {
        updates,
        ...(reads < 8 ? { after: String(reads) } : {}),
      };
      return Promise.resolve(page as ProviderReadKinds[K]["result"]);
    },
    release() {
      release++;
    },
  };
  const owner = new DeliveryBackfill(port, (_parent, updates) => {
    published += updates.length;
    if (published === 128) finished();
    // Interactive work must run before the next bounded publication.
    queueMicrotask(() => interactive++);
  }, (error) => {
    throw error;
  });
  owner.request("tstv1-parent");
  await done;
  assertEquals(reads, 8);
  assertEquals(published, 128);
  assert(interactive >= 7);
  await owner.stop();
  assertEquals(release, 1);
  owner.request("tstv1-parent");
  assertEquals(reads, 8);
});

Deno.test("live delivery is not queued behind complete scans of unrelated parents", async () => {
  const held = Promise.withResolvers<DeliveryPage>();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const calls: string[] = [];
  const port: ProviderReadPort = {
    read: ((_, { parentID, after }: ScanInput, { priority }) => {
      calls.push(`${parentID}:${after ?? "start"}:${priority}`);
      if (parentID === "cold" && !after) {
        started.resolve();
        return held.promise;
      }
      return Promise.resolve({
        updates: [],
        ...(parentID === "live" && !after
          ? { after: "next", reset: true }
          : {}),
      });
    }) as ProviderReadPort["read"],
    release() {},
  };
  let pages = 0;
  const owner = new DeliveryBackfill(port, () => {
    if (++pages === 5) done.resolve();
  }, done.reject);
  try {
    owner.request("cold");
    await started.promise;
    owner.request("another-cold");
    owner.request("live", true);
    owner.request("live", true);
    held.resolve({ updates: [], after: "next" });
    await done.promise;
    assertEquals(calls, [
      "cold:start:background",
      "live:start:attention",
      "another-cold:start:background",
      "live:next:attention",
      "cold:next:background",
    ]);
  } finally {
    await owner.stop();
  }
});

Deno.test("a live refresh survives an older durable cursor and a later refresh during the new pass", async () => {
  const finished = Promise.withResolvers<void>();
  const calls: { after?: string; refresh?: boolean }[] = [];
  const port: ProviderReadPort = {
    read: ((_, { after, refresh }: ScanInput) => {
      calls.push({ after, refresh });
      if (calls.length === 1) {
        // The worker resumed a partial scan from before the receipt changed.
        return Promise.resolve({ updates: [], reset: false, after: "scan" });
      }
      if (calls.length === 3) {
        return Promise.resolve({ updates: [], reset: true, after: "scan" });
      }
      return Promise.resolve({ updates: [] });
    }) as ProviderReadPort["read"],
    release() {},
  };
  const owner = new DeliveryBackfill(port, () => {
    if (calls.length === 3) owner.request("parent", true);
    if (calls.length === 5) finished.resolve();
  }, finished.reject);
  const timeout = setTimeout(() => finished.resolve(), 500);
  try {
    owner.request("parent", true);
    await finished.promise;
    assertEquals(calls, [
      { after: undefined, refresh: true },
      { after: "scan", refresh: false },
      { after: undefined, refresh: true },
      { after: "scan", refresh: false },
      { after: undefined, refresh: true },
    ]);
  } finally {
    clearTimeout(timeout);
    await owner.stop();
  }
});
