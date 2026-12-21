// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type * as Contract from "@otk/contract";
import type * as Legacy from "@otk/protocol";
import { hostedCatalogs } from "../../../core/reports/hosted-catalogs.ts";
import { HostedRevisions } from "../../../core/reports/hosted-reads.ts";

function emptyModels(): Legacy.ModelCatalog {
  return { providers: [], defaultState: "unknown" };
}

function watchResult(
  state: "refreshing" | "ready",
  models?: Contract.SessionModelsResult,
): Contract.DirectoryCatalogWatchResult {
  return {
    paths: { style: "posix" },
    values: {
      models: state === "ready"
        ? { state: "ready", value: models ?? { items: [] } }
        : { state: "refreshing" },
    },
  };
}

Deno.test("hostedCatalogs retries a failed pull without swallowing the sole change edge", async () => {
  const listeners = new Set<() => void>();
  const failures: unknown[] = [];
  const published: Legacy.DirectoryCatalog[] = [];
  let calls = 0;
  const hostController = new AbortController();
  const watchController = new AbortController();
  const revisions = new HostedRevisions();

  const capability = hostedCatalogs(
    {
      watch() {
        calls++;
        if (calls === 1) {
          return Promise.resolve(watchResult("refreshing"));
        }
        if (calls === 2) {
          return Promise.reject(new Error("transient catalog pull error"));
        }
        return Promise.resolve(
          watchResult("ready", {
            items: [{
              ref: { provider: "p1", model: "m1" },
              name: "Model 1",
            }],
            providers: [{
              id: "p1",
              name: "Provider 1",
            }],
          }),
        );
      },
      demand: () => Promise.resolve({}),
      refresh: () => Promise.resolve({}),
    },
    () => true,
    {
      signal: () => hostController.signal,
      generation: () => "g1",
      revisions: () => revisions,
      call: (signal) => ({ signal }),
      result: (p) => p,
      observe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      failed: (error) => failures.push(error),
      models: (value) => ({
        providers: (value.providers ?? []).map((p) => ({
          id: p.id,
          name: p.name ?? p.id,
          models: value.items.filter((m) => m.ref.provider === p.id).map((
            m,
          ) => ({
            id: m.ref.model,
            name: m.name ?? m.ref.model,
            variants: [],
            status: "active" as const,
            free: false,
          })),
        })),
        defaultState: "unknown",
      }),
    },
  )!;

  try {
    const initial = await capability.watch(
      "/p",
      (catalog) => published.push(catalog),
      watchController.signal,
    );
    assertEquals(initial.values.models?.state, "digesting");

    // Single change edge arrives; pull #2 fails transiently.
    for (const listener of listeners) listener();

    // Wait briefly for retry to fire and settle without a second change edge.
    const deadline = Date.now() + 2000;
    while (published.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assertEquals(failures.length, 1);
    assertEquals(calls, 3);
    assertEquals(published.length, 1);
    assertEquals(published[0].values.models?.state, "ready");
    assertEquals(published[0].values.models?.value?.providers[0]?.id, "p1");
  } finally {
    watchController.abort();
    hostController.abort();
  }
});

Deno.test("hostedCatalogs propagates unavailable when pull retries are exhausted", async () => {
  const listeners = new Set<() => void>();
  const failures: unknown[] = [];
  const published: Legacy.DirectoryCatalog[] = [];
  let calls = 0;
  const hostController = new AbortController();
  const watchController = new AbortController();
  const revisions = new HostedRevisions();

  const capability = hostedCatalogs(
    {
      watch() {
        calls++;
        if (calls === 1) {
          return Promise.resolve(watchResult("refreshing"));
        }
        return Promise.reject(new Error("persistent catalog pull failure"));
      },
      demand: () => Promise.resolve({}),
      refresh: () => Promise.resolve({}),
    },
    () => true,
    {
      signal: () => hostController.signal,
      generation: () => "g2",
      revisions: () => revisions,
      call: (signal) => ({ signal }),
      result: (p) => p,
      observe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      failed: (error) => failures.push(error),
      models: () => emptyModels(),
    },
  )!;

  try {
    const initial = await capability.watch(
      "/p",
      (catalog) => published.push(catalog),
      watchController.signal,
    );
    assertEquals(initial.values.models?.state, "digesting");

    for (const listener of listeners) listener();

    const deadline = Date.now() + 3000;
    while (published.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assertEquals(failures.length >= 1, true);
    assertEquals(published.length, 1);
    assertEquals(published[0].values.models?.state, "unavailable");
    assertEquals(typeof published[0].values.models?.failure?.code, "string");
  } finally {
    watchController.abort();
    hostController.abort();
  }
});
