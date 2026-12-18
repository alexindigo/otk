// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { createDirectoryCatalogs } from "../directory-catalogs.ts";
import { createCatalogCodecs, OperationFailure } from "@otk/protocol";
import { catalogPending, catalogReadFeedback } from "../catalog-resource.ts";
import type { CatalogChunk, CatalogPublication } from "@otk/protocol";

Deno.test("an inline catalog lease shares readiness without starting or keeping a global notice", async () => {
  const notices: (string | undefined)[] = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({
      result: Promise.reject(
        new OperationFailure(
          "rejected",
          "action.rejected",
          new Error("Rejected"),
        ),
      ),
      release() {},
    }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    supportsChoice: (kind) => kind === "project",
    noticed: (_directory, scope, failure) => {
      notices.push(failure ? scope : undefined);
    },
  });
  const inline = owner.acquire("/p", { inline: true });
  assertEquals((await inline.view("project").settle()).tag, "failed");
  assertEquals(notices, []);
  const regular = owner.acquire("/p");
  assertEquals(notices, ["watch"]);
  regular.release();
  assertEquals(notices, ["watch", undefined]);
  assertEquals(inline.view("project").state.tag, "failed");
  inline.release();
  owner.stop();
});

Deno.test("transient native.unavailable watch failure keeps inline failed state without raising a global notice", async () => {
  const notices: (string | undefined)[] = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({
      result: Promise.reject(new Error("Native unavailable")),
      release() {},
    }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    supportsChoice: (kind) => kind === "project",
    noticed: (_directory, scope, failure) => {
      notices.push(failure ? scope : undefined);
    },
  });
  const regular = owner.acquire("/p");
  assertEquals((await regular.view("project").settle()).tag, "failed");
  assertEquals(notices, []);
  regular.release();
  owner.stop();
});

Deno.test("a completed catalog kind survives replayed metadata and chunks at its revision", async () => {
  const header: CatalogPublication = {
    directory: "/p",
    instance: "host",
    generation: "g",
    revision: 1,
    paths: { style: "posix", separator: "/" },
    values: { agents: { state: "digesting", revision: 1 } },
  };
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(header), release() {} }),
    refresh: () => Promise.resolve(),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  const agents = lease.view("agents");
  const chunk: CatalogChunk = {
    t: "catalog.chunk",
    directory: "/p",
    instance: "host",
    generation: "g",
    revision: 1,
    transfer: "agents",
    kind: "agents",
    part: 0,
    last: true,
    items: [{ name: "Build", primary: true, mention: true }],
  };
  try {
    await lease.ready();
    owner.receive(chunk);
    const complete = agents.state.value;
    assertEquals(agents.state.tag, "ready");
    owner.receive({ t: "catalog.snapshot", catalog: structuredClone(header) });
    assertEquals(agents.state.tag, "ready");
    assertStrictEquals(agents.state.value, complete);
    owner.receive(structuredClone(chunk));
    assertStrictEquals(agents.state.value, complete);
    owner.receive({
      t: "catalog.snapshot",
      catalog: {
        ...header,
        revision: 2,
        values: { agents: { state: "digesting", revision: 2 } },
      },
    });
    assertEquals(agents.state.tag, "refreshing");
    assertStrictEquals(agents.state.value, complete);
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("catalog Retry ignores a superseded unavailable read", async () => {
  const unavailable = (revision: number): CatalogPublication => ({
    instance: "host",
    directory: "/p",
    generation: "g",
    revision,
    paths: { style: "posix", separator: "/" },
    values: { commands: { state: "unavailable", revision } },
  });
  const refreshes: unknown[] = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(unavailable(1)), release() {} }),
    demand: () => Promise.resolve(),
    refresh: (_directory, kinds) => {
      refreshes.push(kinds);
      return Promise.resolve();
    },
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  const commands = lease.view("commands");
  try {
    await lease.ready();
    assertEquals(lease.view("files").state.tag, "unsupported");
    assertEquals(catalogReadFeedback(lease.view("files"), "files"), undefined);
    const stale = catalogReadFeedback(commands, "commands")?.action;
    owner.receive({ t: "catalog.snapshot", catalog: unavailable(2) });
    stale!.run();
    await Promise.resolve();
    assertEquals(refreshes, []);
    const latest = catalogReadFeedback(commands, "commands")?.action;
    latest!.run();
    await Promise.resolve();
    assertEquals(refreshes, [["commands"]]);
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("catalog Retry replays the failed demand without refreshing other kinds", async () => {
  const kinds = { commands: { state: "digesting", revision: 0 } } as const;
  const header: CatalogPublication = {
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: kinds,
  };
  const calls: unknown[] = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(header), release() {} }),
    demand(directory, selected, intent) {
      calls.push({ directory, selected, intent });
      if (calls.length === 1) {
        return Promise.reject(new Error("Native read rejected"));
      }
      owner.receive({
        t: "catalog.snapshot",
        catalog: {
          ...header,
          revision: 1,
          values: { commands: { state: "ready", revision: 1, value: [] } },
        },
      });
      return Promise.resolve();
    },
    refresh: () => Promise.reject(new Error("Unexpected refresh")),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  const commands = lease.view("commands");
  try {
    await lease.ready();
    assertEquals(catalogReadFeedback(commands, "commands")?.kind, "pending");
    await assertRejects(() => commands.settle(), Error, "Native read rejected");
    assertEquals(commands.state.tag, "failed");
    assertEquals((await commands.settle()).tag, "failed");
    assertEquals(calls.length, 1);
    const ready = Promise.withResolvers<void>();
    const stop = commands.subscribe((state) => {
      if (state.tag === "ready") ready.resolve();
    });
    try {
      const retry = catalogReadFeedback(commands, "commands")?.action;
      assertEquals(retry?.label, "Retry");
      retry!.run();
      await ready.promise;
      assertEquals(commands.state, { tag: "ready", value: [] });
      assertEquals(catalogReadFeedback(commands, "commands"), undefined);
      assertEquals(calls, [
        { directory: "/p", selected: ["commands"], intent: "consumer" },
        { directory: "/p", selected: ["commands"], intent: "consumer" },
      ]);
    } finally {
      stop();
    }
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("choice state distinguishes capability, header, complete value and failure", async () => {
  const header: CatalogPublication = {
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: { agents: { state: "digesting", revision: 0 } },
  };
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(header), release() {} }),
    refresh: () => Promise.resolve(),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  const agents = lease.view("agents");
  await lease.ready();
  assertEquals(agents.state, { tag: "first-loading" });
  assertEquals(lease.view("models").state, { tag: "unsupported" });
  const value = [{ name: "Build", primary: true, mention: true }];
  owner.receive({
    t: "catalog.chunk",
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    transfer: "agents",
    part: 0,
    last: true,
    kind: "agents",
    items: value,
  });
  assertEquals(agents.state, { tag: "ready", value });
  owner.receive({
    t: "catalog.snapshot",
    catalog: {
      ...header,
      revision: 2,
      values: { agents: { state: "digesting", revision: 2 } },
    },
  });
  assertEquals(agents.state, { tag: "refreshing", value });
  owner.receive({
    t: "catalog.snapshot",
    catalog: {
      ...header,
      revision: 3,
      values: {
        agents: {
          state: "unavailable",
          revision: 3,
          failure: {
            code: "native.unavailable",
            diagnosticID: "offline",
            retry: "same-intent",
            facts: { reason: "Offline" },
          },
        },
      },
    },
  });
  const failed = agents.state;
  assertEquals(failed.tag, "failed");
  if (failed.tag === "failed") {
    assertEquals(failed.cause.failure?.reason, "Offline");
  }
  lease.release();
});

Deno.test("a rejected directory watch fails advertised choices and Retry renews the shared watch", async () => {
  let watches = 0;
  const value = [{ name: "Build", primary: true, mention: true }];
  const owner = createDirectoryCatalogs({
    watch(directory) {
      watches++;
      return {
        result: watches === 1
          ? Promise.reject(new Error("Watch unavailable"))
          : Promise.resolve({
            directory,
            generation: "replacement",
            revision: 1,
            paths: { style: "posix" as const, separator: "/" as const },
            values: { agents: { state: "ready" as const, revision: 1, value } },
          }),
        release() {},
      };
    },
    refresh: () => Promise.reject(new Error("Cannot refresh a missing watch")),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    supportsChoice: (kind) => kind === "agents",
  });
  const lease = owner.acquire("/p");
  const agents = lease.view("agents");
  assertEquals(agents.state.tag, "first-loading");
  const one = await agents.settle();
  const two = agents.state;
  assertEquals(one.tag, "failed");
  assertEquals(two.tag, "failed");
  if (one.tag === "failed" && two.tag === "failed") {
    assertEquals(two.cause.diagnosticID, one.cause.diagnosticID);
  }
  assertEquals(lease.view("models").state.tag, "unsupported");
  await Promise.all([agents.refresh(), agents.refresh()]);
  assertEquals(watches, 2);
  assertEquals(agents.state, { tag: "ready", value });
  lease.release();
  owner.stop();
});

Deno.test("directory demand shares watch and publishes only complete contiguous chunks", async () => {
  let watches = 0, releases = 0;
  const initial: CatalogPublication = {
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: { files: { state: "digesting", revision: 0 } },
  };
  const owner = createDirectoryCatalogs({
    watch: () => {
      watches++;
      return {
        result: Promise.resolve(initial),
        release: () => {
          releases++;
        },
      };
    },
    refresh: () => Promise.resolve(),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const a = owner.acquire("/p"), b = owner.acquire("/p");
  await a.ready();
  assertEquals(watches, 1);
  owner.receive({
    t: "catalog.chunk",
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    transfer: "x",
    part: 0,
    last: false,
    kind: "files",
    items: [{ path: "one", canonicalPath: "/p/one", directory: false }],
  });
  assertEquals(a.state.catalog?.values.files?.value, undefined);
  owner.receive({
    t: "catalog.chunk",
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    transfer: "x",
    part: 1,
    last: true,
    kind: "files",
    items: [{ path: "two", canonicalPath: "/p/two", directory: false }],
  });
  assertEquals(b.state.catalog?.values.files?.value?.length, 2);
  a.release();
  assertEquals(releases, 0);
  b.release();
  assertEquals(releases, 1);
  const c = owner.acquire("/p");
  await c.ready();
  assertEquals(c.state.catalog?.values.files?.value, undefined);
  assertEquals(watches, 2);
  c.release();
  owner.stop();
});

for (const kind of ["commands", "agents", "files", "models"] as const) {
  Deno.test(`directory ${kind} readiness waits for its complete value, not a ready header`, async () => {
    const initial: CatalogPublication = {
      instance: "host",
      directory: "/p",
      generation: "g",
      revision: 1,
      paths: { style: "posix", separator: "/" },
      values: {
        skills: { state: "ready", revision: 1, value: [] },
        [kind]: { state: "ready", revision: 1 },
      },
    };
    const owner = createDirectoryCatalogs({
      watch: () => ({ result: Promise.resolve(initial), release() {} }),
      refresh: () => Promise.resolve(),
      demand: () => Promise.resolve(),
      codecs: createCatalogCodecs(),
    });
    const lease = owner.acquire("/p");
    try {
      await lease.ready();
      await lease.ready("skills"); // Unrelated complete choices never wait.
      assertEquals(catalogPending(lease.view(kind).state), true);
      let ready = false;
      const pending = lease.ready(kind).then(() => ready = true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(ready, false);
      // Repeated headers cannot certify a transfer which has not arrived.
      owner.receive({ t: "catalog.snapshot", catalog: initial });
      owner.receive({
        t: "catalog.chunk",
        instance: "host",
        directory: "/p",
        generation: "g",
        revision: 1,
        transfer: "pending",
        part: 0,
        last: false,
        kind,
        items: kind === "models"
          ? [{ kind: "catalog", defaultState: "unknown" }]
          : [],
      } as CatalogChunk);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(ready, false);
      owner.receive({
        t: "catalog.chunk",
        instance: "host",
        directory: "/p",
        generation: "g",
        revision: 1,
        transfer: "pending",
        part: 1,
        last: true,
        kind,
        items: [],
      } as CatalogChunk);
      await pending;
      assertEquals(ready, true);
      assertEquals(catalogPending(lease.view(kind).state), false);
      owner.receive({ t: "catalog.snapshot", catalog: initial });
      assertEquals(catalogPending(lease.view(kind).state), false);
    } finally {
      lease.release();
      owner.stop();
    }
  });
}

Deno.test("replacement catalog headers retain last-good choices without certifying the new value", async () => {
  const initial: CatalogPublication = {
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    paths: { style: "posix", separator: "/" },
    values: { files: { state: "ready", revision: 1, value: [] } },
  };
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(initial), release() {} }),
    refresh: () => Promise.resolve(),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  try {
    await lease.ready("files");
    for (const generation of ["g", "replacement"]) {
      owner.receive({
        t: "catalog.snapshot",
        catalog: {
          ...initial,
          generation,
          revision: 2,
          values: { files: { state: "ready", revision: 2 } },
        },
      });
      assertEquals(lease.view("files").state.value, []);
      assertEquals(lease.view("files").state.tag, "refreshing");
    }
    let settled = false;
    const pending = lease.ready("files").then(() => settled = true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(settled, false);
    lease.release();
    await pending;
    assertEquals(settled, true, "Release retires only the borrower's wait");
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("unrelated catalog metadata cannot invalidate a kind's chunk transfer", async () => {
  const owner = createDirectoryCatalogs({
    watch: () => ({
      result: Promise.resolve({
        directory: "/p",
        generation: "g",
        revision: 0,
        paths: { style: "posix" as const, separator: "/" as const },
        values: { files: { state: "digesting" as const, revision: 0 } },
      }),
      release() {},
    }),
    refresh: () => Promise.resolve(),
    demand: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire("/p");
  await lease.ready();
  owner.receive({
    t: "catalog.chunk",
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    transfer: "a",
    part: 0,
    last: false,
    kind: "files",
    items: [{ path: "one", canonicalPath: "/p/one", directory: false }],
  });
  owner.receive({
    t: "catalog.snapshot",
    catalog: {
      instance: "host",
      directory: "/p",
      generation: "g",
      revision: 2,
      paths: { style: "posix", separator: "/" },
      values: {
        files: { state: "digesting", revision: 0 },
        agents: { state: "digesting", revision: 2 },
      },
    },
  });
  owner.receive({
    t: "catalog.chunk",
    instance: "host",
    directory: "/p",
    generation: "g",
    revision: 1,
    transfer: "a",
    part: 1,
    last: true,
    kind: "files",
    items: [],
  });
  assertEquals(lease.state.catalog?.values.files?.value?.length, 1);
  lease.release();
  owner.stop();
});
