// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Context, EnvironmentView, InstanceID } from "@otk/contract";
import {
  DirectoryCatalog,
  directoryModelsEntry,
} from "../directory-catalog.ts";
import { configCatalog, selection } from "../catalogs.ts";

function directoryFixture() {
  let stdout = "";
  let stderr = "";
  let throws = false;
  let probeGate: Promise<void> | undefined;
  const logs: string[] = [];
  const changes: string[][] = [];
  const persisted = new Map<string, unknown>();
  const context: Context = {
    instanceID: "test" as InstanceID,
    report: {
      open: () => {
        throw new Error("No stream expected");
      },
      close() {},
      status(value) {
        if (value.changed) changes.push([...value.changed]);
      },
      sessions() {},
      transcript() {},
      requests() {},
      projects() {},
    },
    log: ({ text }) => logs.push(text),
    storage: {
      get: ({ key }) => Promise.resolve({ value: persisted.get(key) }),
      put: ({ key, value }) => {
        persisted.set(key, structuredClone(value));
        return Promise.resolve({});
      },
      delete: ({ key }) => {
        persisted.delete(key);
        return Promise.resolve({});
      },
      scan: () => Promise.resolve({ items: [] }),
      batch: () => Promise.resolve({}),
    },
  };
  const environment: EnvironmentView = {
    id: "test",
    epoch: 1,
    facets: {
      home: { path: "/guest/home" },
      process: {
        spawn() {
          throw new Error("Unexpected spawn");
        },
        adopt() {
          throw new Error("Unexpected adopt");
        },
        state() {
          throw new Error("Unexpected state");
        },
        signal() {
          throw new Error("Unexpected signal");
        },
        owned() {
          throw new Error("Unexpected owned");
        },
        env() {
          throw new Error("Unexpected env");
        },
        which: () => Promise.resolve({ path: "/bin/agy" }),
        run: () => {
          if (throws) throw new Error("private failure token");
          return Promise.resolve({ handle: "probe" });
        },
        output: async () => {
          await probeGate;
          return {
            stdout: new Response(stdout).body!,
            stderr: new Response(stderr).body!,
          };
        },
      },
    },
  };
  const life = new AbortController();
  const catalog = new DirectoryCatalog(
    context,
    () => life,
    () => environment,
    () => true,
    (signal) => signal ?? life.signal,
  );
  return {
    catalog,
    changes,
    logs,
    persisted,
    signal: life.signal,
    deferProbe() {
      const gate = Promise.withResolvers<void>();
      probeGate = gate.promise;
      return gate.resolve;
    },
    output(value: string, diagnostic = "", failed = false) {
      stdout = value;
      stderr = diagnostic;
      throws = failed;
    },
  };
}

Deno.test("empty, malformed and failed model probes are unavailable, safely diagnosed, and recover on refresh", async () => {
  const f = directoryFixture();
  for (
    const [stdout, stderr, failed] of [
      ["", "", false],
      ["not a model catalog", "Bearer private-token", false],
      [
        "",
        "Antigravity models probe failed (exit 1): authentication required.",
        false,
      ],
      ["", "", true],
    ] as const
  ) {
    f.output(stdout, stderr, failed);
    await f.catalog.refresh(f.signal);
    const result = (await f.catalog.watch(f.signal)).values.models;
    assertEquals(result?.state, "unavailable");
    assertEquals(result?.value, undefined);
    assertEquals(result?.failure?.retry, "same-intent");
    assert(result?.failure?.facts?.reason);
    assertEquals(JSON.stringify([result, f.logs]).includes("private"), false);
    if (stderr.startsWith("Antigravity models")) {
      assertEquals(result.failure.facts.reason, stderr);
    }
  }
  f.output("supported\tSupported");
  await f.catalog.refresh(f.signal);
  const ready = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(ready?.state, "ready");
  assertEquals(ready?.value?.items[0].ref.model, "supported");
  assertEquals(ready?.failure, undefined);
  f.output("");
  await f.catalog.refresh(f.signal);
  const failed = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(failed?.state, "unavailable");
  assertEquals(failed?.value?.items[0].ref.model, "supported");
});

Deno.test("directory persistence and hydration never publish another session's selected model", async () => {
  const f = directoryFixture();
  const first = configCatalog({
    configOptions: [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "session-a",
      options: [{ value: "supported", name: "Supported" }],
    }],
  });
  f.catalog.observe(first);
  const second = configCatalog({
    configOptions: [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "session-b",
      options: [{ value: "supported", name: "Supported" }],
    }],
  });
  f.catalog.observe(second);
  assertEquals(selection(first).model?.model, "session-a");
  assertEquals(selection(second).model?.model, "session-b");
  assertEquals(
    (await f.catalog.watch(f.signal)).values.models?.value?.defaults,
    undefined,
  );
  const stored = f.persisted.get("catalogs.directory.config");
  assertEquals(JSON.stringify(stored).includes("selected"), false);
  // Old directory caches can still contain a previous session's defaults.
  f.persisted.set("catalogs.directory.config", first);
  f.catalog.reset();
  await f.catalog.ensureCached(f.signal);
  assertEquals(
    (await f.catalog.watch(f.signal)).values.models?.value?.defaults,
    undefined,
  );
  assertEquals(
    (await f.catalog.watch(f.signal)).values.models?.value?.items[0].ref.model,
    "supported",
  );
});

Deno.test("selection-only observations preserve cached directory choices without publishing selections", async () => {
  const f = directoryFixture();
  f.catalog.observe({
    model: {
      configId: "model",
      values: [{ id: "supported", name: "Supported" }],
    },
    mode: { configId: "mode", values: [{ id: "agent", name: "Agent" }] },
    thoughtLevel: {
      configId: "thought_level",
      values: [{ id: "high", name: "High" }],
    },
  });
  const before = await f.catalog.watch(f.signal);
  f.catalog.observe({
    model: { configId: "model", selected: "retired", values: [] },
    mode: { configId: "mode", selected: "other", values: [] },
    thoughtLevel: { configId: "thought_level", selected: "low", values: [] },
  });
  const after = await f.catalog.watch(f.signal);
  assertEquals(after.values.models?.state, "ready");
  assertEquals(after, before);
  const stored = f.persisted.get("catalogs.directory.config");
  assertEquals(JSON.stringify(stored).includes("selected"), false);
  f.catalog.reset();
  await f.catalog.ensureCached(f.signal);
  assertEquals(await f.catalog.watch(f.signal), before);
});

Deno.test("initial model probes report refreshing until discovery succeeds or fails", async () => {
  for (const output of ["supported\tSupported", ""]) {
    const f = directoryFixture();
    f.output(output);
    const release = f.deferProbe();
    try {
      for (let watch = 0; watch < 2; watch++) {
        const models = (await f.catalog.watch(f.signal)).values.models;
        assertEquals(models, { state: "refreshing" });
      }
    } finally {
      release();
      await f.catalog.fetchCliModels(f.signal);
    }
    const models = (await f.catalog.watch(f.signal)).values.models;
    assertEquals(models?.state, output ? "ready" : "unavailable");
    if (output) {
      assertEquals(models?.value?.items[0].ref.model, "supported");
      assertEquals(models?.failure, undefined);
    } else {
      assertEquals(models?.value, undefined);
      assertEquals(models?.failure?.code, "native.unavailable");
    }
  }
});

Deno.test("directoryModelsEntry prioritizes active refresh over prior failure and preserves cached values", () => {
  const cached = {
    model: {
      configId: "model",
      values: [{ id: "supported", name: "Supported" }],
    },
  };
  const failure = {
    code: "native.unavailable" as const,
    retry: "same-intent" as const,
    diagnosticID: "antigravity-models-probe",
    facts: { reason: "no available models returned before timeout" },
  };
  assertEquals(directoryModelsEntry(undefined, failure, true), {
    state: "refreshing",
  });
  const refreshingWithCache = directoryModelsEntry(cached, failure, true);
  assertEquals(refreshingWithCache.state, "refreshing");
  assertEquals(refreshingWithCache.value?.items[0].ref.model, "supported");
  assertEquals(refreshingWithCache.failure, undefined);

  const failedWithCache = directoryModelsEntry(cached, failure, false);
  assertEquals(failedWithCache.state, "unavailable");
  assertEquals(failedWithCache.value?.items[0].ref.model, "supported");
  assertEquals(failedWithCache.failure, failure);

  assertEquals(directoryModelsEntry(undefined, undefined, false), {
    state: "unavailable",
  });
  const ready = directoryModelsEntry(cached, undefined, false);
  assertEquals(ready.state, "ready");
  assertEquals(ready.value?.items[0].ref.model, "supported");
});

Deno.test("retry after failure transitions unavailable -> refreshing -> settled, and identical refresh exits refreshing", async () => {
  const f = directoryFixture();
  f.output(
    "",
    "Antigravity models probe failed (exit 1): no available models returned before timeout.",
  );
  await f.catalog.refresh(f.signal);
  const failed = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(failed?.state, "unavailable");
  assertEquals(
    failed?.failure?.facts?.reason,
    "Antigravity models probe failed (exit 1): no available models returned before timeout.",
  );

  // Retry while failing: must notify and report refreshing while in flight.
  f.changes.length = 0;
  f.output("supported\tSupported");
  const releaseRetry = f.deferProbe();
  const retryRun = f.catalog.refresh(f.signal);
  await Promise.resolve();
  assertEquals(f.changes, [["catalogs.directory"]]);
  const retrying = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(retrying, { state: "refreshing" });
  releaseRetry();
  await retryRun;
  assertEquals(f.changes.length, 2);
  const recovered = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(recovered?.state, "ready");
  assertEquals(recovered?.value?.items[0].ref.model, "supported");
  assertEquals(recovered?.failure, undefined);

  // Refresh with identical model list: enters refreshing with cached value, then notifies back to ready.
  f.changes.length = 0;
  const releaseSame = f.deferProbe();
  const sameRun = f.catalog.refresh(f.signal);
  await Promise.resolve();
  assertEquals(f.changes, [["catalogs.directory"]]);
  const refreshingCached = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(refreshingCached?.state, "refreshing");
  assertEquals(refreshingCached?.value?.items[0].ref.model, "supported");
  assertEquals(refreshingCached?.failure, undefined);
  releaseSame();
  await sameRun;
  assertEquals(f.changes.length, 2);
  const settledCached = (await f.catalog.watch(f.signal)).values.models;
  assertEquals(settledCached?.state, "ready");
  assertEquals(settledCached?.value?.items[0].ref.model, "supported");
});
