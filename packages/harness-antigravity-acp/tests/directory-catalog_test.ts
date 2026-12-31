// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Context, EnvironmentView, InstanceID } from "@otk/contract";
import { DirectoryCatalog } from "../directory-catalog.ts";
import { configCatalog, selection } from "../catalogs.ts";

function directoryFixture() {
  let stdout = "";
  let stderr = "";
  let throws = false;
  const logs: string[] = [];
  const persisted = new Map<string, unknown>();
  const context: Context = {
    instanceID: "test" as InstanceID,
    report: {
      open: () => {
        throw new Error("No stream expected");
      },
      close() {},
      status() {},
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
        output: () =>
          Promise.resolve({
            stdout: new Response(stdout).body!,
            stderr: new Response(stderr).body!,
          }),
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
    logs,
    persisted,
    signal: life.signal,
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
