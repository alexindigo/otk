// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  createDirectoryCatalogs,
  hasReadyDisplayCatalogUpdate,
  heldCatalogKinds,
  isRetainedStaleCatalog,
  preserveRetainedKindsOnSnapshot,
  staleCatalogValuesForRefresh,
} from "../directory-catalogs.ts";
import { createCatalogCodecs, OperationFailure } from "@otk/protocol";
import { catalogPending, catalogReadFeedback } from "../catalog-resource.ts";
import type {
  CatalogChunk,
  CatalogPublication,
  DirectoryCatalog,
  DirectoryCatalogKinds,
  ServerFrame,
} from "@otk/protocol";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";

function retainedChoices(name: string, directory = "/p"): DirectoryCatalog {
  return {
    directory,
    generation: "g",
    revision: 99,
    paths: { style: "posix", separator: "/" },
    values: {
      models: {
        state: "ready",
        revision: 99,
        value: {
          providers: [{
            id: "provider",
            name: "Provider",
            models: [{
              id: name,
              name,
              variants: [],
              status: "active",
              free: false,
            }],
          }],
          defaultState: "unknown",
        },
      },
      agents: {
        state: "ready",
        revision: 99,
        value: [{ name, primary: true, mention: true }],
      },
      commands: { state: "ready", revision: 99, value: [] },
      files: { state: "ready", revision: 99, value: [] },
    },
  };
}

function retainedChoicesFixture(
  supported: readonly (keyof DirectoryCatalogKinds)[] = ["models", "agents"],
) {
  const watches: {
    directory: string;
    result: ReturnType<typeof Promise.withResolvers<DirectoryCatalog>>;
    released: boolean;
  }[] = [];
  const demands: (keyof DirectoryCatalogKinds)[][] = [];
  const codecs = createCatalogCodecs();
  const owner = createDirectoryCatalogs({
    watch(directory) {
      const watch = {
        directory,
        result: Promise.withResolvers<DirectoryCatalog>(),
        released: false,
      };
      watches.push(watch);
      return {
        result: watch.result.promise,
        release: () => watch.released = true,
      };
    },
    demand: (_directory, kinds) => {
      demands.push(kinds);
      return Promise.resolve();
    },
    refresh: () => Promise.resolve(),
    codecs,
    supportsChoice: (kind) => supported.includes(kind),
  });
  const welcome: ServerFrame = {
    t: "welcome",
    protocol: 17,
    requests: fixtureRequests(),
    messages: fixtureMessagePolicy,
    sidecar: {
      version: "test",
      build: "test",
      instance: "test",
      harness: { kind: "test", version: "1", url: "http://127.0.0.1" },
    },
  };
  return { owner, watches, codecs, welcome, demands };
}

Deno.test("isRetainedStaleCatalog distinguishes display-only data from a live capability header", () => {
  const live = retainedChoices("Live");
  assertEquals(isRetainedStaleCatalog(undefined), false);
  assertEquals(isRetainedStaleCatalog(live), false);
  assertEquals(isRetainedStaleCatalog({ ...live, generation: "" }), true);
  assertEquals(
    isRetainedStaleCatalog(staleCatalogValuesForRefresh(live)),
    true,
  );
});

Deno.test("staleCatalogValuesForRefresh keeps only last-known non-file data without mutating the source", () => {
  const initial = retainedChoices("Last known");
  initial.values.agents = {
    ...initial.values.agents!,
    state: "unavailable",
    failure: {
      code: "action.rejected",
      diagnosticID: "old",
      retry: "same-intent",
    },
  };
  Object.assign(initial.values.models!, {
    confirmed: true,
    transferred: true,
    transferState: "refreshing",
  });
  initial.values.skills = { state: "unavailable", revision: 99 };
  const before = structuredClone(initial);
  const retained = staleCatalogValuesForRefresh(initial)!;
  assertEquals(initial, before);
  assertEquals(retained.generation, "");
  assertEquals(retained.revision, 0);
  assertEquals(retained.values.files, undefined);
  for (const kind of ["models", "agents", "commands"] as const) {
    assertEquals<unknown>(retained.values[kind], {
      state: "digesting",
      revision: 0,
      value: initial.values[kind]!.value,
    });
    assertStrictEquals(
      retained.values[kind]!.value,
      initial.values[kind]!.value,
    );
  }
  assertEquals(retained.values.skills, { state: "digesting", revision: 0 });
  assertEquals(heldCatalogKinds(retained, ["models", "agents"]), undefined);
  assertEquals(staleCatalogValuesForRefresh(retained), retained);
  assertEquals(staleCatalogValuesForRefresh(undefined), undefined);
  assertEquals(
    staleCatalogValuesForRefresh({
      ...initial,
      values: { files: initial.values.files },
    }),
    undefined,
  );
});

for (const transition of ["welcome", "reacquire"] as const) {
  for (const consumer of ["view", "demand"] as const) {
    Deno.test(`${transition} admits omitted supported kinds through ${consumer} while retained choices await a live header`, async () => {
      const { owner, watches, welcome, demands } = retainedChoicesFixture([
        "models",
        "agents",
        "files",
        "skills",
      ]);
      let lease = owner.acquire("/p");
      const initial = retainedChoices("Last known");
      watches[0].result.resolve(initial);
      await lease.ready();
      try {
        if (transition === "welcome") {
          owner.receive(welcome);
        } else {
          lease.release();
          lease = owner.acquire("/p");
        }
        assertEquals(lease.state.catalog?.generation, "");
        assertEquals(lease.view("models").state, {
          tag: "refreshing",
          value: initial.values.models!.value!,
        });
        assertEquals(lease.view("agents").state, {
          tag: "refreshing",
          value: initial.values.agents!.value!,
        });
        assertEquals(lease.view("questions").state.tag, "unsupported");
        if (consumer === "view") {
          assertEquals(lease.view("files").state.tag, "first-loading");
          assertEquals(lease.view("skills").state.tag, "first-loading");
        }
        const pending = lease.warm(["files", "skills"]);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assertEquals(demands, [["files", "skills"]]);
        const next = { ...retainedChoices("Fresh"), generation: "replacement" };
        watches[1].result.resolve(next);
        await lease.ready();
        await pending;
        assertEquals(lease.view("files").state.tag, "ready");
        // A live header, unlike stale retained data, owns capability omission.
        assertEquals(lease.view("skills").state.tag, "unsupported");
        await lease.warm(["skills", "questions"]);
        assertEquals(demands, [["files", "skills"]]);
      } finally {
        lease.release();
        owner.stop();
      }
    });
  }

  for (const generation of ["g", "replacement"]) {
    Deno.test(`${transition} retains models and agents until ${generation} replaces their values`, async () => {
      const { owner, watches, codecs, welcome } = retainedChoicesFixture();
      let lease = owner.acquire("/p");
      const initial = retainedChoices("Last known");
      watches[0].result.resolve(initial);
      await lease.ready();
      try {
        if (transition === "welcome") {
          owner.receive(welcome);
        } else {
          lease.release();
          assertEquals(lease.state.catalog, undefined);
          lease = owner.acquire("/p");
        }
        assertEquals(watches.length, 2, "Fresh data is watched immediately");
        assertEquals(watches[0].released, true);
        for (const kind of ["models", "agents", "commands"] as const) {
          assertEquals(lease.view(kind).state, {
            tag: "refreshing",
            value: initial.values[kind]!.value!,
          });
          assertStrictEquals(
            lease.view(kind).state.value,
            initial.values[kind]!.value,
          );
        }
        assertEquals(lease.state.catalog?.values.files, undefined);
        const next = { ...retainedChoices("Fresh"), generation, revision: 1 };
        const header: DirectoryCatalog = {
          ...next,
          values: {
            models: { state: "ready", revision: 1 },
            agents: { state: "ready", revision: 1 },
          },
        };
        watches[1].result.resolve(header);
        await lease.ready();
        assertEquals(lease.state.catalog?.generation, generation);
        assertEquals(lease.state.catalog?.revision, 1);
        for (const kind of ["models", "agents"] as const) {
          assertEquals(lease.view(kind).state, {
            tag: "refreshing",
            value: initial.values[kind]!.value!,
          });
          const items = kind === "models"
            ? [...codecs.models!.chunks(next.values.models!.value!, 100)][0]
            : next.values.agents!.value!;
          owner.receive({
            t: "catalog.chunk",
            instance: "host",
            directory: "/p",
            generation,
            revision: 1,
            transfer: kind,
            kind,
            part: 0,
            last: true,
            items,
          } as CatalogChunk);
          assertEquals(lease.view(kind).state, {
            tag: "ready",
            value: next.values[kind]!.value!,
          });
        }
      } finally {
        lease.release();
        owner.stop();
      }
    });
  }

  Deno.test(`${transition} clears published and watch failures without losing last-known values`, async () => {
    const { owner, watches, welcome } = retainedChoicesFixture();
    let lease = owner.acquire("/p");
    const initial = retainedChoices("Last known");
    owner.receive({
      t: "catalog.snapshot",
      catalog: { ...initial, instance: "host" },
    });
    owner.receive({
      t: "catalog.snapshot",
      catalog: {
        ...initial,
        instance: "host",
        revision: 100,
        values: {
          ...initial.values,
          agents: {
            state: "unavailable",
            revision: 100,
            failure: {
              code: "action.rejected",
              diagnosticID: "stale",
              retry: "same-intent",
            },
          },
        },
      },
    });
    assertEquals(lease.view("agents").state.tag, "failed");
    // Neither the published failure nor a failed watch belongs to the next read.
    watches[0].result.reject(new Error("Watch failed"));
    await lease.ready();
    assertEquals(lease.view("models").state.tag, "failed");
    if (transition === "welcome") {
      owner.receive(welcome);
    } else {
      lease.release();
      lease = owner.acquire("/p");
    }
    try {
      assertEquals(lease.state.watchFailure, undefined);
      for (const kind of ["models", "agents"] as const) {
        assertEquals(lease.view(kind).state, {
          tag: "refreshing",
          value: initial.values[kind]!.value!,
        });
        assertEquals(lease.state.catalog?.values[kind]?.failure, undefined);
      }
    } finally {
      lease.release();
      owner.stop();
    }
  });
}

Deno.test("retained directory choices are bounded and recently reused entries survive eviction", () => {
  const { owner } = retainedChoicesFixture();
  const remember = (directory: string) => {
    const lease = owner.acquire(directory);
    owner.receive({
      t: "catalog.snapshot",
      catalog: { ...retainedChoices(directory, directory), instance: "host" },
    });
    lease.release();
  };
  try {
    for (let i = 0; i < 64; i++) remember(`/p${i}`);
    const reused = owner.acquire("/p0");
    assertEquals(reused.view("models").state.tag, "refreshing");
    reused.release();
    remember("/new");
    const recent = owner.acquire("/p0");
    const evicted = owner.acquire("/p1");
    const other = owner.acquire("/other");
    assertEquals(recent.view("models").state.tag, "refreshing");
    assertEquals(evicted.view("models").state.tag, "first-loading");
    assertEquals(other.view("models").state.tag, "first-loading");
    recent.release();
    evicted.release();
    other.release();
  } finally {
    owner.stop();
  }
});

Deno.test("stop clears active choices, releases watches and prevents retained choices from being reacquired", () => {
  const { owner, watches, welcome } = retainedChoicesFixture();
  const retired = owner.acquire("/retired");
  owner.receive({
    t: "catalog.snapshot",
    catalog: { ...retainedChoices("Retired", "/retired"), instance: "host" },
  });
  retired.release();
  const active = owner.acquire("/p");
  owner.receive({
    t: "catalog.snapshot",
    catalog: { ...retainedChoices("Active"), instance: "host" },
  });
  owner.stop();
  assertEquals(active.state.catalog, undefined);
  assertEquals(active.state.watchFailure, undefined);
  assertEquals(watches.every((watch) => watch.released), true);
  assertThrows(() => owner.acquire("/retired"), Error, "stopped");
  assertThrows(() => owner.acquire("/p"), Error, "stopped");
  owner.receive(welcome);
  assertEquals(watches.length, 2);
  active.release();
  owner.stop();
});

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

Deno.test("2.453b: preserveRetainedKindsOnSnapshot keeps retained supported choices omitted from a transient header", () => {
  const live = retainedChoices("Cached");
  const retained = staleCatalogValuesForRefresh(live)!;
  const transientValues: DirectoryCatalog["values"] = {
    commands: { state: "digesting", revision: 1 },
  };
  const preserved = preserveRetainedKindsOnSnapshot(
    retained,
    transientValues,
    (kind) => kind === "models" || kind === "agents",
  );
  assertEquals(preserved.models, {
    state: "digesting",
    revision: 0,
    value: live.values.models!.value,
  });
  assertEquals(preserved.agents, {
    state: "digesting",
    revision: 0,
    value: live.values.agents!.value,
  });
  assertEquals(preserved.commands, { state: "digesting", revision: 1 });
  // Unsupported kinds are not preserved.
  const modelsOnly = preserveRetainedKindsOnSnapshot(
    retained,
    transientValues,
    (kind) => kind === "models",
  );
  assertEquals(modelsOnly.models?.value, live.values.models!.value);
  assertEquals(modelsOnly.agents, undefined);
  // Live (non-stale) previous catalogs do not override explicit omissions.
  assertEquals(
    preserveRetainedKindsOnSnapshot(live, transientValues, () => true),
    transientValues,
  );
});

Deno.test("2.453b: initialCatalog, transient snapshot preservation, seedFromInitial, and onCatalogReady work together", async () => {
  const cached = staleCatalogValuesForRefresh(retainedChoices("Cached"))!;
  const saved: DirectoryCatalog[] = [];
  let seeded: DirectoryCatalog | undefined = cached;
  const watches: ReturnType<typeof Promise.withResolvers<DirectoryCatalog>>[] =
    [];
  const owner = createDirectoryCatalogs({
    watch() {
      const watch = Promise.withResolvers<DirectoryCatalog>();
      watches.push(watch);
      return { result: watch.promise, release() {} };
    },
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    supportsChoice: (kind) => kind === "models" || kind === "agents",
    initialCatalog: (directory) => directory === "/p" ? seeded : undefined,
    onCatalogReady: (_directory, catalog) => saved.push(catalog),
  });
  const lease = owner.acquire("/p");
  try {
    // Frame 0 starts with cached display models/agents in refreshing state.
    assertEquals(lease.view("models").state, {
      tag: "refreshing",
      value: cached.values.models!.value!,
    });
    assertEquals(lease.view("agents").state, {
      tag: "refreshing",
      value: cached.values.agents!.value!,
    });
    assertEquals(heldCatalogKinds(lease.state.catalog, ["models"]), undefined);
    assertEquals(saved.length, 0);

    // Transient snapshot header omits models/agents: retained values stay painted!
    watches[0].resolve({
      directory: "/p",
      generation: "g2",
      revision: 1,
      paths: { style: "posix", separator: "/" },
      values: { commands: { state: "digesting", revision: 1 } },
    });
    await lease.ready();
    assertEquals(lease.view("models").state, {
      tag: "refreshing",
      value: cached.values.models!.value!,
    });
    assertEquals(lease.view("agents").state, {
      tag: "refreshing",
      value: cached.values.agents!.value!,
    });
    assertEquals(saved.length, 0);

    // Live chunk makes agents ready and triggers onCatalogReady.
    owner.receive({
      t: "catalog.chunk",
      directory: "/p",
      instance: "host",
      generation: "g2",
      revision: 2,
      transfer: "agents-1",
      kind: "agents",
      part: 0,
      last: true,
      items: [{ name: "Live Agent", primary: true, mention: true }],
    });
    assertEquals(lease.view("agents").state.tag, "ready");
    assertEquals(saved.length, 1);
    assertEquals(
      hasReadyDisplayCatalogUpdate(cached, lease.state.catalog),
      true,
    );

    // seedFromInitial hydrates an acquired directory that started before IDB resolved.
    seeded = undefined;
    const late = owner.acquire("/late");
    assertEquals(late.state.catalog, undefined);
    seeded = staleCatalogValuesForRefresh(retainedChoices("Late", "/late"))!;
    const lateOwner = createDirectoryCatalogs({
      watch: () => ({
        result: Promise.withResolvers<DirectoryCatalog>().promise,
        release() {},
      }),
      demand: () => Promise.resolve(),
      refresh: () => Promise.resolve(),
      codecs: createCatalogCodecs(),
      initialCatalog: (dir) => dir === "/late" ? seeded : undefined,
    });
    seeded = undefined;
    const lateLease = lateOwner.acquire("/late");
    assertEquals(lateLease.state.catalog, undefined);
    seeded = staleCatalogValuesForRefresh(retainedChoices("Late", "/late"))!;
    lateOwner.seedFromInitial?.();
    assertEquals(lateLease.view("models").state.tag, "refreshing");
    lateLease.release();
    lateOwner.stop();
    late.release();
  } finally {
    lease.release();
    owner.stop();
  }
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
