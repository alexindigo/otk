// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  type AgentOption,
  type CatalogPublication,
  createCatalogCodecs,
  type ModelCatalog,
  type ModelRef,
} from "@otk/protocol";
import {
  type ComposerConnection,
  createComposerSelection,
  createDirectoryCatalogs,
  createDrafts,
  createModelCatalog,
  emptyDraft,
  type StateFactory,
} from "../mod.ts";
import {
  type ComposerSelectionOptions,
  createActiveDirectoryViews,
} from "../composer-selection.ts";

Deno.test("opening effort promotes the first catalog read without changing the draft", async () => {
  const drafts = createDrafts(), key = "s";
  const connection = { key: 1, connected: true, agents: false, models: true };
  const catalogOwner = createModelCatalog({
    connection: () => ({ ...connection, available: true }),
    load: () => Promise.resolve(catalog),
  });
  let promotions = 0;
  let live = false;
  const borrowed = {
    ...catalogOwner,
    get state() {
      return catalogOwner.state;
    },
    settle() {
      promotions++;
      return catalogOwner.settle();
    },
  };
  const owner = createComposerSelection({
    draft: () => drafts.get(key),
    change: drafts.writer(key),
    context: () => undefined,
    connection: () => connection,
    load: {
      agents: () => Promise.resolve([]),
      models: () => Promise.resolve(catalog),
    },
    prefs: {
      get: () => ({ "models.favourite": [], "models.recent": [] }),
      set: () => Promise.resolve(),
    },
    get modelCatalog() {
      return live ? borrowed : undefined;
    },
  });
  try {
    const before = drafts.get(key);
    owner.connect();
    live = true;
    owner.connect();
    assertEquals(owner.state.models.tag, "first-loading");
    owner.openPicker("effort", "pointer");
    assertEquals(owner.state.picker, { kind: "effort", reason: "pointer" });
    assertEquals(promotions, 1);
    assertEquals(drafts.get(key), before);
    await catalogOwner.settle();
    assertEquals(owner.state.models.tag, "ready");
  } finally {
    owner.dispose();
    catalogOwner.dispose();
  }
});

const first = { provider: "one", model: "first" },
  second = { provider: "two", model: "second" };
const catalog: ModelCatalog = {
  defaultState: "configured",
  default: first,
  providers: [
    {
      id: "one",
      name: "One",
      models: [{
        id: "first",
        name: "First",
        status: "active",
        variants: ["low", "high"],
        free: false,
      }],
    },
    {
      id: "two",
      name: "Two",
      models: [{
        id: "second",
        name: "Second",
        status: "active",
        variants: ["high"],
        free: false,
      }],
    },
  ],
};
const agents: AgentOption[] = [{ name: "build" }, { name: "plan" }, {
  name: "review",
  model: second,
  variant: "high",
}];

Deno.test("composer agent refresh reserves its work before synchronous loading publication", async () => {
  const drafts = createDrafts();
  let calls = 0, joins = 0;
  const owner = createComposerSelection({
    draft: () => drafts.get("s"),
    change: drafts.writer("s"),
    context: () => undefined,
    connection: () => ({
      key: 1,
      connected: true,
      agents: true,
      models: false,
    }),
    load: {
      agents: () => {
        calls++;
        return Promise.resolve(agents);
      },
      models: () => Promise.resolve(catalog),
    },
    prefs: {
      get: () => ({ "models.favourite": [], "models.recent": [] }),
      set: () => Promise.resolve(),
    },
  });
  const release = owner.subscribe((state) => {
    if (state.agents.tag === "first-loading" && joins++ < 3) {
      void owner.refreshAgents();
    }
  });
  try {
    owner.connect();
    await owner.ready();
    assertEquals(
      calls,
      1,
      "Loading subscribers launched duplicate agent requests",
    );
    assertEquals(owner.state.agents.value, agents);
  } finally {
    release();
    owner.dispose();
  }
});

Deno.test("composer agent lifetime aborts retired loads and readiness follows the replacement", async () => {
  const drafts = createDrafts();
  let connection = { key: 1, connected: true, agents: true, models: false };
  const requests: {
    signal?: AbortSignal;
    done: ReturnType<typeof Promise.withResolvers<AgentOption[]>>;
  }[] = [];
  const owner = createComposerSelection({
    draft: () => drafts.get("s"),
    change: drafts.writer("s"),
    context: () => undefined,
    connection: () => connection,
    load: {
      agents: (signal?: AbortSignal) => {
        const done = Promise.withResolvers<AgentOption[]>();
        requests.push({ signal, done });
        return done.promise;
      },
      models: () => Promise.resolve(catalog),
    },
    prefs: {
      get: () => ({ "models.favourite": [], "models.recent": [] }),
      set: () => Promise.resolve(),
    },
  });
  try {
    owner.connect();
    const ready = owner.ready(), initial = owner.refreshAgents();
    await Promise.resolve();
    connection = { ...connection, key: 2 };
    owner.connect();
    await Promise.resolve();
    assertEquals(
      requests[0].signal?.aborted,
      true,
      "Agent request has no cancellation owner",
    );
    requests[1].done.resolve(agents);
    await ready;
    requests[0].done.resolve([{ name: "stale" }]);
    await initial;
    assertEquals(owner.state.agents.value, agents);
    const last = owner.refreshAgents();
    await Promise.resolve();
    owner.dispose();
    assertEquals(requests[2].signal?.aborted, true);
    requests[2].done.resolve([{ name: "disposed" }]);
    await last;
    assertEquals(owner.state.agents.value, agents);
  } finally {
    owner.dispose();
    for (const request of requests) request.done.resolve(agents);
  }
});
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture(
  load?: {
    agents?(): Promise<AgentOption[]>;
    models?(): Promise<ModelCatalog>;
  },
  initialConnection?: ComposerConnection,
  factory?: StateFactory,
  directories?: Pick<
    ComposerSelectionOptions,
    "directoryCatalog" | "activeDirectoryCatalog"
  >,
) {
  const drafts = createDrafts(), write = drafts.writer("server/session");
  let connection: ComposerConnection = initialConnection ??
    { key: "socket-1", connected: true, agents: true, models: true };
  const prefs = {
    "models.favourite": [] as ModelRef[],
    "models.recent": [] as ModelRef[],
  };
  const writes: { key: string; value: ModelRef[] }[] = [];
  const owner = createComposerSelection({
    ...directories,
    factory,
    draft: () => drafts.get("server/session"),
    change: write,
    context: () => undefined,
    connection: () => connection,
    load: {
      agents: load?.agents ?? (() => Promise.resolve(agents)),
      models: load?.models ?? (() => Promise.resolve(catalog)),
    },
    prefs: {
      get: () => prefs,
      set: (key, value) => {
        writes.push({ key, value });
        prefs[key] = value;
        return Promise.resolve();
      },
    },
  });
  owner.connect();
  return {
    owner,
    write,
    prefs,
    writes,
    connection: (next: ComposerConnection) => {
      connection = next;
      owner.connect();
    },
  };
}

function directoryFixture(directory: string) {
  const digesting = {
    directory,
    instance: "instance",
    generation: directory,
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "digesting", revision: 0 },
      agents: { state: "digesting", revision: 0 },
    },
  } satisfies CatalogPublication;
  const directories = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch: () => ({ result: Promise.resolve(digesting), release() {} }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
  });
  const lease = directories.acquire(directory);
  return {
    lease,
    publish(values: CatalogPublication["values"], revision = 1) {
      directories.receive({
        t: "catalog.snapshot",
        catalog: { ...digesting, revision, values },
      });
    },
    dispose() {
      lease.release();
      directories.stop();
    },
  };
}

function readyDirectoryValues(): CatalogPublication["values"] {
  return {
    models: { state: "ready", revision: 1, value: catalog },
    agents: {
      state: "ready",
      revision: 1,
      value: [
        { name: "build", primary: true, mention: false },
        { name: "helper", primary: false, mention: true },
      ],
    },
  };
}

Deno.test("active directory views read the next lease before sync without changing subscriptions", async () => {
  const first = directoryFixture("/view-first");
  const second = directoryFixture("/view-second");
  let active: typeof first.lease | undefined = first.lease;
  let changes = 0;
  const binding = createActiveDirectoryViews(() => active, () => changes++);
  try {
    await Promise.resolve();
    assertStrictEquals(binding.sync(), first.lease);
    assertEquals(changes, 1);
    assertStrictEquals(binding.sync(), first.lease);
    assertEquals(changes, 1);

    active = second.lease;
    second.publish(readyDirectoryValues());
    const models = binding.models;
    assertStrictEquals(models?.state.value, catalog);
    assertEquals(binding.agents?.state.value?.map((agent) => agent.name), [
      "build",
    ]);
    assertStrictEquals(binding.lease, first.lease);
    assertEquals(changes, 1, "reading the next view must not notify");

    assertStrictEquals(binding.sync(), second.lease);
    assertStrictEquals(binding.models, models);
    assertEquals(changes, 2);
    first.publish(readyDirectoryValues());
    assertEquals(changes, 2, "the old view must no longer notify");
    active = undefined;
    assertStrictEquals(binding.sync(), undefined);
    assertEquals(changes, 3);
    assertStrictEquals(binding.models, undefined);
    second.publish({}, 2);
    assertEquals(changes, 3);
  } finally {
    binding.dispose();
    first.dispose();
    second.dispose();
  }
  active = second.lease;
  assertStrictEquals(binding.sync(), undefined);
  assertStrictEquals(binding.models, undefined);
});

Deno.test("composer observes a late-bound directory catalog without reconnecting", async () => {
  const directory = directoryFixture("/late");
  let active: typeof directory.lease | undefined;
  const f = fixture(
    {
      models: () => new Promise(() => {}),
    },
    undefined,
    undefined,
    { activeDirectoryCatalog: () => active },
  );
  const views: string[] = [];
  const stop = f.owner.subscribe((state) => views.push(state.models.tag));
  try {
    assertEquals(f.owner.state.models.tag, "first-loading");
    active = directory.lease;
    f.owner.connect();
    await Promise.resolve();
    assertEquals(f.owner.state.models.tag, "first-loading");
    const waiting = f.owner.ready();
    directory.publish(readyDirectoryValues());
    assertEquals(views.at(-1), "ready");
    await waiting;
    assertEquals(f.owner.state.pending, false);
    assertEquals(f.owner.modelPicker().tag, "choices");
    assertEquals(f.owner.agentPicker().rows?.map((agent) => agent.name), [
      "build",
    ]);
  } finally {
    stop();
    f.owner.dispose();
    directory.dispose();
  }
});

Deno.test("composer releases retired directory subscriptions and finishes readiness on the replacement", async () => {
  const first = directoryFixture("/first");
  const second = directoryFixture("/second");
  let active = first.lease;
  let fallbackLoads = 0;
  const f = fixture(
    {
      agents: () => {
        fallbackLoads++;
        return Promise.resolve([]);
      },
      models: () => {
        fallbackLoads++;
        return Promise.resolve(catalog);
      },
    },
    undefined,
    undefined,
    {
      directoryCatalog: first.lease,
      activeDirectoryCatalog: () => active,
    },
  );
  let notices = 0;
  const stop = f.owner.subscribe(() => notices++);
  try {
    await Promise.resolve();
    const waiting = f.owner.ready();
    active = second.lease;
    f.owner.connect();
    second.publish(readyDirectoryValues());
    await waiting;
    const before = notices;
    first.publish(readyDirectoryValues());
    assertEquals(notices, before, "the retired lease still has a subscriber");
    assertEquals(f.owner.state.models.value, catalog);
    assertEquals(fallbackLoads, 0);
    f.owner.dispose();
    const afterDispose = notices;
    second.publish({}, 2);
    assertEquals(notices, afterDispose);
  } finally {
    stop();
    f.owner.dispose();
    first.dispose();
    second.dispose();
  }
});

Deno.test("composer shows a late directory failure instead of staying first-loading", async () => {
  const directory = directoryFixture("/failed");
  let active: typeof directory.lease | undefined;
  const f = fixture(
    {
      agents: () => new Promise(() => {}),
      models: () => new Promise(() => {}),
    },
    undefined,
    undefined,
    { activeDirectoryCatalog: () => active },
  );
  try {
    active = directory.lease;
    f.owner.connect();
    await Promise.resolve();
    directory.publish({
      models: { state: "unavailable", revision: 1 },
      agents: { state: "unavailable", revision: 1 },
    });
    assertEquals(f.owner.state.models.tag, "failed");
    assertEquals(f.owner.state.agents.tag, "failed");
    assertEquals(f.owner.state.pending, false);
    assertEquals(f.owner.modelPicker().tag, "status");
    await f.owner.ready();
  } finally {
    f.owner.dispose();
    directory.dispose();
  }
});

Deno.test("composer cycles agent identities independently of display labels", async () => {
  const f = fixture({
    agents: () =>
      Promise.resolve([
        { id: "build", name: "Build" },
        { id: "review", name: "Friendly reviewer" },
      ]),
  });
  try {
    await f.owner.ready();
    assertEquals(f.owner.selection().input.agent, "build");
    await f.owner.cycleAgent(1);
    assertEquals(f.owner.selection().input.agent, "review");
    assertEquals(f.owner.selection().agent.name, "Friendly reviewer");
    await f.owner.cycleAgent(1);
    assertEquals(f.owner.selection().input.agent, "build");
  } finally {
    f.owner.dispose();
  }
});

Deno.test("composer owns initial readiness, refresh coalescing, errors and last good catalog", async () => {
  let pending = deferred<ModelCatalog>(), calls = 0;
  const f = fixture({
    models: () => {
      calls++;
      return pending.promise;
    },
  });
  assertEquals(f.owner.state.models.tag, "first-loading");
  assertEquals(f.owner.modelPicker(), { tag: "status" });
  const ready = f.owner.ready(), joined = f.owner.refreshModels();
  await Promise.resolve();
  assertEquals(calls, 1);
  pending.resolve(catalog);
  await Promise.all([ready, joined]);
  assertEquals(f.owner.selection().input.model, first);
  pending = deferred<ModelCatalog>();
  const failed = f.owner.refreshModels();
  assertEquals(f.owner.state.models.value, catalog);
  assertEquals(f.owner.modelPicker().tag, "choices");
  pending.reject(new Error("catalog offline"));
  await failed;
  const failure = f.owner.state.models;
  assertEquals(failure.tag, "failed");
  if (failure.tag === "failed") {
    assertEquals(failure.cause.failure?.reason, "OTK has no further details");
  }
  assertEquals(f.owner.state.models.value, catalog);
  assertEquals(f.owner.modelPicker(), { tag: "status" });
  await f.owner.ready();
  assertEquals(calls, 2, "Readiness does not repeatedly retry a known failure");
  pending = deferred<ModelCatalog>();
  const retry = f.owner.refreshModels();
  pending.resolve({ providers: [], defaultState: "unknown" });
  await retry;
  assertEquals(f.owner.state.models.tag, "ready");
  assertEquals(f.owner.state.models.value, {
    providers: [],
    defaultState: "unknown",
  });
  assertEquals(f.owner.modelPicker(), { tag: "status" });
  f.owner.dispose();
});

Deno.test("composer logic remains invocation-current when a StateFactory publishes its revision later", async () => {
  let publish!: () => void, calls = 0, notices = 0;
  const factory: StateFactory = <T extends object>(initial: T) => {
    const queued = structuredClone(initial),
      listeners = new Set<(state: T) => void>();
    publish = () => {
      Object.assign(initial, queued);
      for (const listener of listeners) listener(initial);
    };
    return {
      state: initial,
      update(change: (value: T) => void) {
        change(queued);
      },
      reconcile<V extends object>(target: V, value: V) {
        Object.assign(target, value);
      },
      subscribe(listener: (state: T) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  };
  const f = fixture(
    {
      agents: () => {
        calls++;
        return Promise.resolve(agents);
      },
      models: () => {
        calls++;
        return Promise.resolve(catalog);
      },
    },
    undefined,
    factory,
  );
  const release = f.owner.subscribe(() => notices++);
  try {
    await f.owner.ready();
    assertEquals(calls, 2);
    assertEquals(f.owner.state.connected, true);
    assertEquals(f.owner.selection().input, {
      agent: "build",
      model: first,
      variant: undefined,
    });
    assertEquals(notices, 0);
    publish();
    assertEquals(notices, 1);
  } finally {
    release();
    f.owner.dispose();
  }
});

Deno.test("composer reconnect never joins or applies old connection work, even while an old readiness call is waiting", async () => {
  const requests = [
    deferred<ModelCatalog>(),
    deferred<ModelCatalog>(),
    deferred<ModelCatalog>(),
    deferred<ModelCatalog>(),
  ];
  let calls = 0;
  const f = fixture({ models: () => requests[calls++].promise });
  const beforeReconnect = f.owner.ready();
  await Promise.resolve();
  f.connection({
    key: "socket-2",
    connected: true,
    agents: true,
    models: true,
  });
  const afterReconnect = f.owner.ready();
  await Promise.resolve();
  assertEquals(calls, 2);
  requests[1].resolve(catalog);
  await Promise.all([beforeReconnect, afterReconnect]);
  requests[0].resolve({ providers: [], defaultState: "unknown" });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(f.owner.state.models.value, catalog);
  assertEquals(f.owner.state.models.tag, "ready");
  f.connection({
    key: "socket-3",
    connected: true,
    agents: true,
    models: true,
  });
  await Promise.resolve();
  f.connection({
    key: "socket-4",
    connected: true,
    agents: true,
    models: true,
  });
  const latest = f.owner.ready();
  await Promise.resolve();
  requests[3].resolve({ ...catalog, default: second });
  await latest;
  requests[2].reject(new Error("old connection failed"));
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(f.owner.state.models.tag, "ready");
  assertEquals(f.owner.selection().model.value, second);
  f.owner.dispose();
});

Deno.test("composer late agent cycle cannot overwrite a newer manual choice", async () => {
  const pending = deferred<AgentOption[]>();
  let hold = false;
  const f = fixture({
    agents: () => hold ? pending.promise : Promise.resolve(agents),
  });
  await f.owner.ready();
  hold = true;
  const cycle = f.owner.cycleAgent(1);
  await Promise.resolve();
  f.owner.chooseAgent("review");
  pending.resolve(agents);
  await cycle;
  assertEquals(f.owner.selection().input, {
    agent: "review",
    model: second,
    variant: "high",
  });
  f.owner.dispose();
});

Deno.test("composer disposal suppresses late loads and capability absence performs no load", async () => {
  const pending = deferred<ModelCatalog>();
  const f = fixture({ models: () => pending.promise });
  let notices = 0;
  const stop = f.owner.subscribe(() => notices++);
  await Promise.resolve();
  f.owner.dispose();
  const atDispose = notices;
  pending.resolve(catalog);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(notices, atDispose);
  assertEquals(f.owner.state.models.value, undefined);
  f.owner.chooseModel(second);
  assertEquals(f.owner.selection().model.value, undefined);
  stop();
  let calls = 0;
  const g = fixture({
    models: () => {
      calls++;
      return Promise.resolve(catalog);
    },
  }, { key: "legacy", connected: true, agents: false, models: false });
  await g.owner.ready();
  assertEquals(g.owner.state.models.tag, "unsupported");
  assertEquals(g.owner.state.agents.tag, "unsupported");
  assertEquals(g.owner.selection().model.value, undefined);
  assertEquals(calls, 0);
  g.owner.dispose();
});

Deno.test("composer cycles share client choice intents and shell projection omits variant without losing the normal choice", async () => {
  const f = fixture();
  await f.owner.ready();
  await Promise.all([f.owner.cycleAgent(1), f.owner.cycleAgent(1)]);
  assertEquals(f.owner.selection().input, {
    agent: "review",
    model: second,
    variant: "high",
  });
  f.owner.cycleVariant();
  assertEquals(f.owner.selection().variant.value, "high");
  assertEquals(f.owner.selection().variant.userChosen, false);
  assertEquals(f.owner.selection().variantChoice, undefined);
  assertEquals(f.owner.selection().input.variant, undefined);
  f.owner.cycleVariant();
  assertEquals(f.owner.selection().variant.value, "high");
  f.write((draft) => ({ ...draft, mode: "shell" }));
  const shellDraft = f.write((draft) => draft);
  assertEquals(f.owner.selection().applies, {
    agent: true,
    model: true,
    variant: false,
  });
  assertEquals(f.owner.selection().input, { agent: "review", model: second });
  f.owner.cycleVariant();
  assertStrictEquals(f.write((draft) => draft), shellDraft);
  f.write((draft) => ({ ...draft, mode: "normal" }));
  assertEquals(f.owner.selection().variant.value, "high");
  f.owner.dispose();
});

Deno.test("new-session composer stars and unstars a model across adapter slots", async () => {
  const drafts = createDrafts();
  const prefs = {
    "models.favourite": [] as ModelRef[],
    "models.recent": [] as ModelRef[],
  };
  const owner = createComposerSelection({
    draft: () => drafts.get("draft"),
    change: drafts.writer("draft"),
    context: () => undefined,
    connection: () => ({
      key: "new-session",
      connected: true,
      agents: false,
      models: true,
    }),
    load: {
      agents: () => Promise.resolve([]),
      models: () => Promise.resolve(catalog),
    },
    slottedModels: () => [
      { slot: "slot-a", label: "Adapter A", catalog, connected: true },
      { slot: "slot-b", label: "Adapter B", catalog, connected: true },
    ],
    prefs: {
      get: () => prefs,
      publishFirst: true,
      set: (key, value) => {
        prefs[key] = value;
        return Promise.resolve();
      },
    },
  });
  try {
    const modelStars = () =>
      (owner.modelPicker().rows ?? []).flatMap(({ items }) =>
        items.filter(({ ref }) =>
          ref.provider === first.provider && ref.model === first.model
        ).map(({ favourite }) => favourite)
      );
    assertEquals(modelStars(), [false, false]);

    const add = owner.toggleFavourite(first);
    const favourites = owner.modelPicker().rows?.find(({ key }) =>
      key === "favourites"
    );
    assertEquals(favourites?.label, "Favourites");
    assertEquals(favourites?.items.map(({ slot }) => slot), [
      "slot-a",
      "slot-b",
    ]);
    assertEquals(modelStars(), [true, true]);
    await add;
    assertEquals(prefs["models.favourite"], [first]);

    const remove = owner.toggleFavourite(first);
    assertEquals(
      owner.modelPicker().rows?.some(({ key }) => key === "favourites"),
      false,
    );
    assertEquals(modelStars(), [false, false]);
    await remove;
    assertEquals(prefs["models.favourite"], []);
  } finally {
    owner.dispose();
  }
});

Deno.test("composer serializes favourite writes, recovers from failure and records only successful normal sends using captured model identity", async () => {
  const drafts = createDrafts(),
    prefs = {
      "models.favourite": [] as ModelRef[],
      "models.recent": [] as ModelRef[],
    };
  const calls: {
    key: string;
    value: ModelRef[];
    done: ReturnType<typeof deferred<void>>;
  }[] = [];
  const owner = createComposerSelection({
    draft: () => emptyDraft(),
    change: drafts.writer("s"),
    context: () => undefined,
    connection: () => ({
      key: "none",
      connected: false,
      agents: false,
      models: false,
    }),
    load: {
      agents: () => Promise.resolve([]),
      models: () => Promise.resolve(catalog),
    },
    prefs: {
      get: () => prefs,
      set: (key, value) => {
        const done = deferred<void>();
        calls.push({ key, value, done });
        return done.promise.then(() => {
          prefs[key] = value;
        });
      },
    },
  });
  const add = owner.toggleFavourite(first),
    remove = owner.toggleFavourite(first);
  const captured = { ...second };
  const recent = owner.recordSent({ model: captured }, "normal", false);
  captured.model = "changed after send";
  await Promise.resolve();
  assertEquals(calls.length, 1);
  calls[0].done.resolve();
  await add;
  await Promise.resolve();
  assertEquals(calls[1].value, []);
  calls[1].done.resolve();
  await remove;
  await Promise.resolve();
  assertEquals(calls[2].value, [second]);
  calls[2].done.resolve();
  await recent;
  await owner.recordSent({ model: first }, "shell", false);
  await owner.recordSent({ model: first }, "normal", true);
  assertEquals(calls.length, 3);
  const failed = owner.toggleFavourite(first);
  await Promise.resolve();
  calls[3].done.reject(new Error("save failed"));
  await assertRejects(() => failed, Error, "save failed");
  const recovered = owner.toggleFavourite(second);
  await Promise.resolve();
  calls[4].done.resolve();
  await recovered;
  assertEquals(prefs["models.favourite"], [second]);
  owner.dispose();
});

Deno.test("composer readiness allows the current draft choice made during first load to become the submitted selection", async () => {
  const pending = deferred<ModelCatalog>(),
    f = fixture({ models: () => pending.promise });
  const submission = f.owner.ready().then(() => f.owner.selection().input);
  f.owner.chooseModel(second);
  f.owner.chooseVariant("high");
  assertEquals(f.owner.selection().input.model, second);
  assertEquals(f.owner.selection().input.variant, "high");
  pending.resolve(catalog);
  assertEquals(await submission, {
    agent: "build",
    model: second,
    variant: "high",
  });
  f.owner.dispose();
});
