// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DirectoryCatalogs } from "../catalogs.ts";
import type {
  CatalogReadOptions,
  ScheduledCatalogReads,
} from "../catalog-executor.ts";

Deno.test("V1 model consumer notifies the parked warm attempt without cancelling it", async () => {
  const calls: [string, string, boolean | undefined, boolean][] = [];
  const parked = Promise.withResolvers<void>();
  const models = { providers: [], defaultState: "unknown" as const };
  const catalogs = new DirectoryCatalogs({
    read(kind: string, _input: unknown, options: CatalogReadOptions) {
      calls.push([kind, options.priority, options.optional, !!options.warm]);
      if (kind !== "catalog.models") return Promise.resolve([]);
      if (options.warm) {
        return new Promise((resolve, reject) => {
          const abort = () => reject(options.signal!.reason);
          options.signal!.addEventListener("abort", abort, { once: true });
          options.warm!.addEventListener("abort", () => {
            options.signal!.removeEventListener("abort", abort);
            assertEquals(options.signal!.aborted, false);
            resolve(models);
          }, { once: true });
          parked.resolve();
        });
      }
      return Promise.resolve(models);
    },
    release() {},
  } as unknown as ScheduledCatalogReads, { pending: 4 });
  const view = catalogs.acquire("/project");
  try {
    const warm = catalogs.demand("/project", {
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
    });
    await Promise.race([parked.promise, warm]);
    assertEquals(view.snapshot().values.models?.state, "digesting");
    await catalogs.demand("/project", {
      kinds: ["models"],
      intent: "consumer",
    });
    await warm;
    assertEquals(view.snapshot().values.models, {
      state: "ready",
      revision: 1,
      value: models,
    });
    assertEquals(calls, [
      ["catalog.models", "background", true, true],
      ["catalog.agents", "background", undefined, false],
      ["catalog.commands", "background", undefined, false],
      ["catalog.skills", "background", undefined, false],
    ]);
  } finally {
    view.release();
    await catalogs.stop();
  }
});

Deno.test("retaining agent decoration does not retain file discovery demand", async () => {
  let closed = 0;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const catalogs = new DirectoryCatalogs(
    {
      read: () => Promise.resolve({ physical: "/p", items: [] }),
      release() {},
    } as unknown as ScheduledCatalogReads,
    {
      pending: 8,
      contributions: {
        agents: () => Promise.resolve([]),
      },
      watch: () =>
        ({
          close() {
            closed++;
            end();
          },
          [Symbol.dispose]() {},
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                ended.then(() => ({ done: true as const, value: undefined })),
            };
          },
        }) as Deno.FsWatcher,
    },
  );
  const colors = catalogs.acquire("/p"), files = catalogs.acquire("/p");
  await colors.get("agents");
  await files.get("files");
  files.release();
  assertEquals(closed, 1);
  assertEquals(colors.snapshot().values.files?.value, undefined);
  colors.release();
  await catalogs.stop();
});
