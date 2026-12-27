// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
import type * as Legacy from "@otk/protocol";
import {
  catalogReadSettled,
  hostedCatalogs,
} from "../../../core/reports/hosted-catalogs.ts";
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

/** An adapter whose kinds change only when their own demand settles. */
function answering(
  demand: (
    kind: string,
    values: Contract.DirectoryCatalogValues,
  ) => Promise<void>,
) {
  const values: Contract.DirectoryCatalogValues = {
    commands: { state: "refreshing" },
    skills: { state: "refreshing" },
  };
  const watched = new Set<AbortSignal>();
  const demanded: string[] = [];
  const life = new AbortController();
  const revisions = new HostedRevisions();
  const capability = hostedCatalogs(
    {
      watch(_input, { signal }) {
        signal.throwIfAborted();
        watched.add(signal);
        return Promise.resolve({
          paths: { style: "posix" },
          values: structuredClone(values),
        });
      },
      async demand({ kinds }) {
        assertEquals(
          [...watched].some((signal) => !signal.aborted),
          true,
          "the values are borrowed before the read starts",
        );
        for (const kind of kinds) {
          demanded.push(kind);
          await demand(kind, values);
        }
        return {};
      },
      refresh: () => Promise.resolve({}),
    },
    () => true,
    {
      signal: () => life.signal,
      generation: () => "g",
      revisions: () => revisions,
      call: (signal) => ({ signal }),
      result: (p) => p,
      observe: () => () => {},
      failed: () => {},
      models: () => emptyModels(),
    },
  )!;
  return {
    answer: capability.answer!,
    watch: capability.watch,
    watched,
    demanded,
    values,
    life,
  };
}

Deno.test("a hosted demand is answered from the catalog its reads settled in, without another watch", async () => {
  const outage = {
    code: "native.unavailable",
    retry: "same-intent",
    diagnosticID: "outage",
  } as const;
  const f = answering((kind, values) => {
    if (kind === "commands") {
      values.commands = { state: "unavailable", failure: outage };
      return Promise.reject(new Error("Native read failed"));
    }
    values.skills = { state: "ready", value: [{ name: "review" }] };
    return Promise.resolve();
  });
  const catalog = await f.answer("/p", {
    kinds: ["commands", "skills", "files"],
    intent: "consumer",
  });
  // One kind's published failure neither hides nor cuts short the other.
  assertEquals(catalog.values.commands?.state, "unavailable");
  assertEquals(catalog.values.commands?.failure, outage);
  assertEquals(catalog.values.skills?.value, [{ name: "review" }]);
  assertEquals(f.demanded, ["commands", "skills"], "files is not offered");
  assertEquals(f.watched.size, 1);
  assertEquals([...f.watched].every((signal) => signal.aborted), true);
});

Deno.test("a hosted demand rejects with its read's cause when no outcome was published", async () => {
  const unpublished = answering(() =>
    Promise.reject(new Error("Read attempt retired"))
  );
  await assertRejects(
    () => unpublished.answer("/p", { kinds: ["commands"], intent: "warm" }),
    Error,
    "Read attempt retired",
  );
  assertEquals(
    [...unpublished.watched].every((signal) => signal.aborted),
    true,
  );
  // The instance ended with the read, so there is no catalog to answer from.
  const ended = answering(() => {
    ended.life.abort(new Error("Instance ended"));
    return Promise.reject(new Error("Connection lost"));
  });
  await assertRejects(
    () => ended.answer("/p", { kinds: ["commands"], intent: "warm" }),
    Error,
    "Connection lost",
  );
});

Deno.test("a kind invalidated while another kind still reads is answered with its replacement", async () => {
  const skills = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  const old = { state: "ready" as const, value: [{ name: "old" }] };
  let reads = 0;
  const f = answering(async (kind, values) => {
    if (kind === "skills") {
      await skills.promise;
      values.skills = { state: "ready", value: [{ name: "review" }] };
    } else if (++reads === 1) values.commands = old;
    else {
      await replacement.promise;
      values.commands = { state: "ready", value: [{ name: "new" }] };
    }
  });
  const answered = f.answer("/p", {
    kinds: ["commands", "skills"],
    intent: "consumer",
  });
  while (reads < 1) await Promise.resolve();
  // The adapter keeps the last value while it reads the kind again.
  f.values.commands = { ...old, state: "refreshing" };
  skills.resolve();
  let early = false;
  void answered.then(() => early = true);
  for (let i = 0; i < 100; i++) await Promise.resolve();
  assertEquals(early, false, "a value being replaced is not an outcome");
  assertEquals(f.demanded, ["commands", "skills", "commands"]);
  assertEquals(f.watched.size, 1);
  assertEquals(
    [...f.watched].some((signal) => signal.aborted),
    false,
    "the replacement read keeps its borrower",
  );
  replacement.resolve();
  const catalog = await answered;
  assertEquals(catalog.values.commands?.state, "ready");
  assertEquals(catalog.values.commands?.value?.map(({ name }) => name), [
    "new",
  ]);
  assertEquals([...f.watched].every((signal) => signal.aborted), true);
});

Deno.test("a kind that never settles is asked for again only while the catalog moves on", async () => {
  let reads = 0;
  const f = answering((_kind, values) => {
    reads++;
    values.commands = {
      state: "refreshing",
      value: [{ name: `kept ${Math.min(reads, 3)}` }],
    };
    return Promise.resolve();
  });
  await assertRejects(
    () => f.answer("/p", { kinds: ["commands"], intent: "consumer" }),
    HarnessError,
    "did not settle while reading commands",
  );
  assertEquals(reads, 4, "three reads moved on, the fourth did not");
  assertEquals([...f.watched].every((signal) => signal.aborted), true);
});

Deno.test("a rejected read whose kind only keeps an older value rejects with its cause", async () => {
  const f = answering((_kind, values) => {
    values.commands = { state: "refreshing", value: [{ name: "kept" }] };
    return Promise.reject(new Error("Read attempt retired"));
  });
  await assertRejects(
    () => f.answer("/p", { kinds: ["commands"], intent: "consumer" }),
    Error,
    "Read attempt retired",
  );
});

Deno.test("catalogReadSettled is true for a finished read only, whatever value is kept", () => {
  assertEquals(catalogReadSettled(undefined), false);
  assertEquals(catalogReadSettled({ state: "digesting", revision: 1 }), false);
  assertEquals(
    catalogReadSettled({ state: "digesting", revision: 1, value: [] }),
    false,
  );
  assertEquals(catalogReadSettled({ state: "unavailable", revision: 1 }), true);
  assertEquals(
    catalogReadSettled({ state: "ready", revision: 1, value: [] }),
    true,
  );
});

Deno.test("a live watch publishes the settled catalog before its demand is answered", async () => {
  // This host never announces a change, so only the answer can publish it.
  const f = answering((_kind, values) => {
    values.skills = { state: "ready", value: [{ name: "review" }] };
    return Promise.resolve();
  });
  const order: unknown[] = [];
  const browser = new AbortController();
  const listen = (directory: string) =>
    f.watch(
      directory,
      ({ values, revision }) =>
        order.push([directory, values.skills?.state, revision]),
      browser.signal,
    );
  await listen("/p");
  await listen("/other");
  const demand = { kinds: ["skills" as const], intent: "consumer" as const };
  const { revision } = await f.answer("/p", demand);
  order.push("answered");
  assertEquals(order, [["/p", "ready", revision], "answered"]);
  // Nothing changed since, so nothing is published twice.
  await f.answer("/p", demand);
  assertEquals(order.length, 2);
  browser.abort();
  await f.answer("/p", demand);
  assertEquals(order.length, 2);
});
