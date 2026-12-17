// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type CatalogPublication,
  createCatalogCodecs,
  type IndexEntry,
  knownDerived,
  type ModelCatalog,
  type ServerFrame,
} from "@otk/protocol";
import {
  type ClientSidecars,
  collectReconnectDemands,
  createDirectoryCatalogs,
  createIndex,
  createMemoryCacheStorage,
  createServerResources,
  createSession,
  createState,
  LocalCache,
  resolveCatalogTarget,
  sessionCatalogBindingKey,
  SidecarConnection,
  type SidecarState,
  summaryMeter,
} from "@otk/client";
import {
  connectRequests,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { shellEntry } from "./shell-fixture.ts";

const flush = async (turns = 20) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function digestEntry(provider = "openrouter", model = "gemini"): IndexEntry {
  const entry = shellEntry("tstv1-meter", "/p");
  entry.digest = {
    state: "ready",
    revision: 1,
    turns: {},
    last: knownDerived(
      {
        callID: "c1",
        model: { provider, model },
        context: {
          input: 100,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
      "call",
      1,
    ),
  };
  return entry;
}

function makeModelCatalog(contextLimit?: number): ModelCatalog {
  return {
    defaultState: "unknown",
    providers: [{
      id: "openrouter",
      name: "OpenRouter",
      models: [{
        id: "gemini",
        name: "Gemini",
        variants: [],
        status: "active",
        free: false,
        ...(contextLimit !== undefined ? { contextLimit } : {}),
      }],
    }],
  };
}

function digestingHeader(
  directory: string,
  instance: string,
  generation: string,
): CatalogPublication {
  return {
    directory,
    instance,
    generation,
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "digesting", revision: 0 },
      agents: { state: "digesting", revision: 0 },
    },
  };
}

Deno.test("2.324: failed startup catalogs.demand before harness connected is re-demanded on reconnect and resolves Limit pending to known", async () => {
  let watchCount = 0;
  let demandCount = 0;
  const demandCalls: { kinds: string[]; intent: string }[] = [];
  const owner = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch(directory) {
      watchCount++;
      return {
        result: Promise.resolve(
          digestingHeader(directory, "host", `g-${watchCount}`),
        ),
        release() {},
      };
    },
    demand(directory, kinds, intent) {
      demandCount++;
      demandCalls.push({ kinds: [...kinds], intent });
      if (demandCount === 1) {
        return Promise.reject(new Error("The operation has not completed"));
      }
      owner.receive({
        t: "catalog.snapshot",
        catalog: {
          ...digestingHeader(directory, "host", `g-${watchCount}`),
          revision: 1,
          values: {
            models: {
              state: "ready",
              revision: 1,
              value: makeModelCatalog(1048576),
            },
            agents: { state: "digesting", revision: 0 },
          },
        },
      });
      return Promise.resolve();
    },
    refresh: () => Promise.resolve(),
  });
  const lease = owner.acquire("/p");
  const models = lease.view("models");
  try {
    // 1. Initial warm demand fails during startup before native-ready.
    await lease.warm(["models"]).catch(() => {});
    await flush();
    assertEquals(models.state.tag, "failed");

    // 2. Subsequent harness: connected triggers reconnect().
    // Must re-demand "models" and resolve summaryMeter to "known".
    owner.reconnect?.();
    await flush();
    assertEquals(
      demandCalls.length,
      2,
      "reconnect() must re-demand kinds whose startup demand failed",
    );
    assertEquals(demandCalls[1], { kinds: ["models"], intent: "warm" });
    assertEquals(models.state.tag, "ready");
    assertEquals(summaryMeter(digestEntry(), models.state), {
      tokens: 120,
      phase: "known",
      limit: 1048576,
      fraction: 120 / 1048576,
    });
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("2.324: pre-welcome LocalCache capabilities never create a route-less host partition before welcome", async () => {
  const storage = createMemoryCacheStorage();
  const principals = new Map<string, string>();
  const principalStore = {
    getItem: (key: string) => principals.get(key) ?? null,
    setItem: (key: string, value: string) => {
      principals.set(key, value);
    },
  };
  const primed = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 10,
  });
  primed.setPrincipal("alice");
  await primed.saveRoster({
    projects: [{ directory: "/p", added: true, inactive: false, lastVisit: 1 }],
    summaries: {},
    serverCapabilities: {
      capabilities: ["catalogs", "models"],
      defaultInstance: "p-91d9",
      instances: { "p-91d9": ["catalogs", "models"] },
    },
  });

  const store = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: "connecting",
      harness: "connecting",
      capabilities: [],
      connectionVersion: 0,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  const watches: unknown[] = [];
  connection.rpc.start = ((method: string, params: unknown) => {
    if (method === "catalogs.watch") watches.push(params);
    return {
      result: Promise.resolve(
        digestingHeader(
          (params as { directory: string }).directory,
          (params as { instance?: string }).instance ?? "host",
          "g1",
        ),
      ),
      release() {},
    };
  }) as SidecarConnection["rpc"]["start"];
  connection.rpc.call = () => Promise.resolve(undefined) as never;
  connection.send = () => {};
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
    connection: () => connection,
    start() {},
    stop() {},
    add: () => Promise.resolve("added"),
    remove() {},
  };
  let receive!: (id: string, frame: ServerFrame) => void;
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({
      storage,
      principalStore,
      now: () => 20,
    }),
    sidecars: (listener) => {
      receive = listener;
      return sidecars;
    },
  });
  try {
    // Allow LocalCache.loadRoster() to populate cachedCapabilities before welcome.
    await new Promise((resolve) => setTimeout(resolve, 10));
    resources.scope({ sidecarId: "local", directory: "/p" });
    await flush();

    // Must NOT have started a route-less catalogs.watch before welcome!
    assertEquals(
      watches,
      [],
      "pre-welcome cachedCapabilities must not create a route-less host catalog partition",
    );

    // Now welcome arrives with named roster instance p-91d9.
    store.update((draft) => {
      draft.list[0].status = "connected";
      draft.list[0].harness = "connected";
      draft.list[0].capabilities = ["catalogs", "models"];
      draft.list[0].roster = {
        default: "p-91d9",
        instances: [{
          id: "p-91d9",
          kind: "test",
          label: "p-91d9",
          version: "1",
          status: "connected",
          capabilities: ["catalogs", "models"],
        }],
      };
    });
    receive("local", {
      t: "welcome",
      protocol: 17,
      messages: fixtureMessagePolicy,
      requests: { ...fixtureRequests(), principal: "alice" },
      roster: store.state.list[0].roster,
      sidecar: {
        version: "test",
        build: "test",
        instance: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    });
    await flush();

    assertEquals(
      watches,
      [{ directory: "/p", instance: "p-91d9" }],
      "post-welcome catalog watch must route explicitly to the roster instance",
    );
  } finally {
    resources.stop();
  }
});

Deno.test("2.324: session rebinds directory catalog after welcome when pre-welcome catalogs() was undefined, bumps reactivity, and warms models", async () => {
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      queueMicrotask(() =>
        replyRequest(
          connection.rpc,
          frame,
          fixturePage("tstv1-meter", [], undefined, {
            id: "tstv1-meter",
            directory: "/p",
            projectID: "p",
            title: "Meter",
            archived: false,
            time: { created: 1, updated: 2 },
          }),
        )
      );
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const demanded: { kinds: string[]; intent: string }[] = [];
  const owner = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch(directory) {
      return {
        result: Promise.resolve(digestingHeader(directory, "host", "g-post")),
        release() {},
      };
    },
    demand(directory, kinds, intent) {
      demanded.push({ kinds: [...kinds], intent });
      owner.receive({
        t: "catalog.snapshot",
        catalog: {
          ...digestingHeader(directory, "host", "g-post"),
          revision: 1,
          values: {
            models: {
              state: "ready",
              revision: 1,
              value: makeModelCatalog(1048576),
            },
            agents: { state: "digesting", revision: 0 },
          },
        },
      });
      return Promise.resolve();
    },
    refresh: () => Promise.resolve(),
  });

  let welcomed = false;
  let catalogReads = 0;
  let revisionUpdates = 0;
  const entry = digestEntry();
  const session = createSession(
    () => connection,
    () => entry,
    (initial) => {
      const state = createState(initial);
      if (
        typeof initial === "object" && initial !== null &&
        "revision" in initial && Object.keys(initial).length === 1
      ) {
        state.subscribe(() => {
          revisionUpdates++;
        });
      }
      return state;
    },
    undefined,
    false,
    undefined,
    (_target, directory) => {
      catalogReads++;
      if (!welcomed) return undefined;
      return {
        directory: owner.acquire(directory),
        frecency: {
          entries: [],
          scores: new Map(),
          revision: 0,
          subscribe: () => () => {},
          ready: () => Promise.resolve(),
          release() {},
        },
      };
    },
  );
  try {
    // 1. Pre-welcome: catalogs() returns undefined -> falls back, must NOT lock catalogKey.
    session.open({ sidecarId: "local", sessionID: entry.id });
    await flush();
    assertEquals(session.directoryCatalog, undefined);
    assertEquals(demanded, []);
    const updatesBeforeWelcome = revisionUpdates;

    // 2. Post-welcome: catalogs() now returns the real directory catalog.
    welcomed = true;
    session.receive("local", {
      t: "welcome",
      protocol: 17,
      messages: fixtureMessagePolicy,
      requests: { ...fixtureRequests(), principal: "alice" },
      sidecar: {
        version: "test",
        build: "test",
        instance: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    });
    await flush();

    assert(
      catalogReads >= 2,
      "session must re-query catalogs() after welcome when pre-welcome returned undefined",
    );
    assert(
      revisionUpdates > updatesBeforeWelcome,
      "session must bump reactive revision when models rebinds post-welcome",
    );
    assert(
      session.directoryCatalog !== undefined,
      "session must bind directory catalog after welcome",
    );
    assert(
      demanded.some((d) => d.kinds.includes("models") && d.intent === "warm"),
      "session must warm models on its own directory catalog lease",
    );
    assertEquals(summaryMeter(entry, session.models?.state), {
      tokens: 120,
      phase: "known",
      limit: 1048576,
      fraction: 120 / 1048576,
    });
  } finally {
    session.stop();
    owner.stop();
    connection.rpc.close();
  }
});

Deno.test("2.324: summaryMeter returns unknown (not pending) when refreshing catalog already contains exact model with no contextLimit", () => {
  const entry = digestEntry("openrouter", "gemini");
  // Exact model present in refreshing catalog with undefined contextLimit -> unknown.
  assertEquals(
    summaryMeter(entry, {
      tag: "refreshing",
      value: makeModelCatalog(undefined),
    }),
    { tokens: 120, phase: "unknown" },
  );
  // Exact model present in refreshing catalog with 0 contextLimit -> unknown.
  assertEquals(
    summaryMeter(entry, {
      tag: "refreshing",
      value: makeModelCatalog(0),
    }),
    { tokens: 120, phase: "unknown" },
  );
  // Refreshing catalog WITHOUT that model -> still pending.
  assertEquals(
    summaryMeter(entry, {
      tag: "refreshing",
      value: { defaultState: "unknown", providers: [] },
    }),
    { tokens: 120, phase: "pending" },
  );
  // first-loading -> still pending.
  assertEquals(
    summaryMeter(entry, { tag: "first-loading" }),
    { tokens: 120, phase: "pending" },
  );
});

Deno.test("2.324: named helpers collectReconnectDemands, resolveCatalogTarget, and sessionCatalogBindingKey enforce invariants", () => {
  // collectReconnectDemands merges active demands + failed demand operations,
  // promoting consumer over warm and ignoring refresh failures.
  const merged = collectReconnectDemands(
    new Map([["agents", { intent: "warm" as const }]]),
    new Map([
      ["models", { operation: "demand" as const, intent: "warm" as const }],
      ["agents", { operation: "demand" as const, intent: "consumer" as const }],
      ["commands", { operation: "refresh" as const }],
    ]),
  );
  assertEquals(
    new Map(merged),
    new Map([
      ["agents", "consumer"],
      ["models", "warm"],
    ]),
  );

  // resolveCatalogTarget blocks pre-welcome route-less partitions while
  // supporting legacy welcomed servers and rostered instances.
  assertEquals(
    resolveCatalogTarget({
      welcomed: false,
      hasRoster: false,
      hasCapabilities: false,
      rosteredTarget: undefined,
    }),
    undefined,
  );
  assertEquals(
    resolveCatalogTarget({
      welcomed: true,
      hasRoster: false,
      hasCapabilities: false,
      rosteredTarget: undefined,
    }),
    "",
  );
  assertEquals(
    resolveCatalogTarget({
      welcomed: true,
      hasRoster: true,
      hasCapabilities: true,
      rosteredTarget: "p-91d9",
    }),
    "p-91d9",
  );

  // sessionCatalogBindingKey distinguishes acquired vs unacquired fallback.
  assertEquals(sessionCatalogBindingKey(false, undefined), undefined);
  assert(
    sessionCatalogBindingKey(false, { directory: "/p", owner: "host" }) !==
      sessionCatalogBindingKey(true, { directory: "/p", owner: "host" }),
  );
});
