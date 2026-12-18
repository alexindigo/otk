// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { EventRefresh } from "@otk/harness";

Deno.test("EventRefresh replaces queued work and fences a held result by key", async () => {
  const failures: unknown[] = [],
    reads: string[] = [],
    published: string[] = [];
  const refresh = new EventRefresh(
    new AbortController().signal,
    (error) => failures.push(error),
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  try {
    refresh.request("project:/one", async (current) => {
      reads.push("held");
      entered.resolve();
      await release.promise;
      if (current()) published.push("held");
    });
    await entered.promise;
    refresh.request("project:/one", (current) => {
      reads.push("superseded");
      if (current()) published.push("superseded");
      return Promise.resolve();
    });
    refresh.request("project:/one", (current) => {
      reads.push("latest");
      if (current()) published.push("latest");
      return Promise.resolve();
    });
    refresh.request("project:/two", (current) => {
      reads.push("other");
      if (current()) published.push("other");
      completed.resolve();
      return Promise.resolve();
    });
    release.resolve();
    await completed.promise;
    assertEquals(reads, ["held", "latest", "other"]);
    assertEquals(published, ["latest", "other"]);
    assertEquals(failures, []);
  } finally {
    release.resolve();
    await refresh.stop();
  }
});

Deno.test("EventRefresh cancels a retired generation and joins its cleanup", async () => {
  const generation = new AbortController();
  const failures: unknown[] = [], steps: string[] = [];
  const refresh = new EventRefresh(
    generation.signal,
    (error) => failures.push(error),
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    refresh.request("project:/one", async (current) => {
      entered.resolve();
      await release.promise;
      if (current()) steps.push("stale publication");
      steps.push("cleanup");
    });
    await entered.promise;
    refresh.request("project:/two", () => {
      steps.push("queued work");
      return Promise.resolve();
    });
    generation.abort();
    assert(refresh.signal.aborted);
    const stopped = refresh.stop().then(() => steps.push("joined"));
    release.resolve();
    await stopped;
    assertEquals(steps, ["cleanup", "joined"]);
    assertEquals(failures, []);
  } finally {
    release.resolve();
    await refresh.stop();
  }
});
