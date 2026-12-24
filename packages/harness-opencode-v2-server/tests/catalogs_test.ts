// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { type NativeReadLane, ReadAdmission } from "../read-admission.ts";
import { roundTripModelCatalog } from "../../../tests/support/catalog-round-trip.ts";
import {
  catalogReaders,
  mapAgents,
  mapCommands,
  mapConfig,
  mapModels,
  mapSkills,
  mergeCommands,
  type NativeAgent,
  type NativeConfig,
  type NativeModel,
  type NativeProvider,
} from "../catalog-readers.ts";
import {
  isLocationNotFoundError,
  readWithLocationFallback,
  V2Client,
  V2HttpFailure,
} from "../client.ts";
import { CatalogExecutor, V2Catalogs } from "../catalogs.ts";
import { readAvailableModels } from "../transfer.ts";
import { V2OperationFailure } from "../native-failures.ts";
import type { NativeCatalogReads } from "../catalog-facts.ts";
import { CatalogFiles } from "../catalog-files.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { cfg } from "../../../tests/support/config.ts";

function model(id = "model", cost: NativeModel["cost"] = []): NativeModel {
  return {
    id,
    modelID: id,
    providerID: "provider",
    name: id,
    variants: [{ id: "high", headers: { secret: "do-not-expose" } }],
    status: "active",
    enabled: true,
    cost,
    limit: { context: 200000, output: 10000 },
    time: { released: 1000 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    settings: { apiKey: "do-not-expose" },
    headers: { Authorization: "do-not-expose" },
  };
}
const provider: NativeProvider = {
  id: "provider",
  name: "Provider",
  activation: "auto",
  package: "secret-package",
  settings: { apiKey: "do-not-expose" },
};
const config: NativeConfig = [{ type: "directory", path: "/config" }, {
  type: "document",
  path: "/config/opencode.json",
  info: {
    model: { providerID: "provider", model: "model", variant: "high" },
    providers: {
      provider: {
        settings: { apiKey: "do-not-expose" },
        models: { model: { name: "configured" } },
      },
    },
  },
}];
const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } };

Deno.test("V2 missing location recognizes native errors and their HTTP wrappers", () => {
  const kind = "LocationNotFoundError";
  const message = "Location not found: /deleted-worktree";
  const native = { _tag: kind, message };
  const http = new V2HttpFailure(404, { message }, undefined, native);
  const operation = new V2OperationFailure(
    "unavailable",
    "native.unavailable",
    http,
  );
  for (
    const error of [
      native,
      { detail: { kind } },
      { data: { name: kind } },
      new V2HttpFailure(404, { message, kind }),
      new V2HttpFailure(404, { message }, undefined, { name: kind }),
      new V2OperationFailure("unavailable", "native.unavailable", undefined, {
        status: 404,
        reason: message,
      }),
      operation,
    ]
  ) assert(isLocationNotFoundError(error));
  for (
    const error of [
      new V2HttpFailure(404, { message }, "SessionNotFoundError"),
      new V2HttpFailure(401, { message }, kind, native),
      new V2HttpFailure(500, { message }, kind, native),
      new V2HttpFailure(404, { message: "Not found" }),
      new TypeError(message),
    ]
  ) assertFalse(isLocationNotFoundError(error));
});

Deno.test("V2 missing location fallback makes one unscoped attempt and propagates its failure", async () => {
  const scoped = { _tag: "LocationNotFoundError" };
  const unscoped = new V2HttpFailure(404, {
    message: "Location not found: /instance",
  });
  const locations: (string | undefined)[] = [];
  const error = await assertRejects(() =>
    readWithLocationFallback((location) => {
      locations.push(location?.directory);
      return Promise.reject(location ? scoped : unscoped);
    }, "/deleted-worktree")
  );
  assertEquals(locations, ["/deleted-worktree", undefined]);
  assert(error === unscoped);
});

Deno.test("V2 catalog restarts all model reads at instance scope when a location disappears", async () => {
  const directory = "/deleted-worktree";
  const location = { directory: "/instance" };
  const nativeModel = model();
  const calls: [string, string | null][] = [];
  const lifetime = new AbortController();
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.5.1", pid: 42 },
    10_000,
    lifetime.signal,
    (input) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const requested = url.searchParams.get("location[directory]");
      calls.push([path, requested]);
      if (requested && path !== "/api/model") {
        return Promise.resolve(Response.json({
          _tag: "LocationNotFoundError",
          message: `Location not found: ${directory}`,
        }, { status: 404 }));
      }
      const data = {
        "/api/agent": [{ id: "build", name: "Build", mode: "primary" }],
        "/api/model": [requested ? model("discard-this-model") : nativeModel],
        "/api/provider": [provider],
        "/api/model/default": nativeModel,
      };
      assert(path === "/api/config" || Object.hasOwn(data, path));
      return Promise.resolve(Response.json(
        path === "/api/config"
          ? config
          : { location, data: data[path as keyof typeof data] },
      ));
    },
  );
  const readers = catalogReaders(() => client);
  const catalogs = new V2Catalogs(
    () => client,
    () => Promise.resolve(directory),
    cfg().digest,
    { pending: 4, concurrency: 2, requestms: 10_000 },
    () => {},
  );
  try {
    const agents = await readers["catalog.agents"]!(
      { directory },
      lifetime.signal,
    );
    assertEquals(agents.map((agent) => agent.id), ["build"]);
    assertEquals(calls.splice(0), [
      ["/api/agent", directory],
      ["/api/agent", null],
    ]);
    const catalog = await readers["catalog.models"]!(
      { directory },
      lifetime.signal,
    );
    assertEquals(catalog.default, { provider: "provider", model: "model" });
    assertEquals(catalog.defaultVariant, "high");
    assertEquals(catalog.providers[0].models.map(({ id }) => id), ["model"]);
    assertEquals(calls.splice(0), [
      ["/api/model", directory],
      ["/api/provider", directory],
      ["/api/model", null],
      ["/api/provider", null],
      ["/api/model/default", null],
      ["/api/config", null],
    ]);
    assertEquals(
      await readAvailableModels(
        {
          client: () => client,
          catalogs: () => catalogs,
        },
        { directory },
        lifetime.signal,
      ),
      { items: [{ provider: "provider", model: "model", variants: ["high"] }] },
    );
  } finally {
    lifetime.abort();
    await catalogs.stop();
    await client.join();
  }
});

Deno.test("V2 agent and model catalogs propagate unrelated errors without retrying at instance scope", async () => {
  const location = { directory: "/deleted-worktree" };
  const failure = {
    _tag: "LocationNotFoundError",
    message: "Location not found: /deleted-worktree",
  };
  const cases = [
    { status: 404, body: { ...failure, _tag: "SessionNotFoundError" } },
    { status: 404, body: { message: "Not found" } },
    { status: 401, body: failure },
    { status: 500, body: failure },
    { status: undefined },
  ];
  for (const { status, body } of cases) {
    const lifetime = new AbortController();
    const calls: (string | null)[] = [];
    const client = new V2Client(
      { endpoint: { url: "http://127.0.0.1:42" }, version: "2.5.1", pid: 42 },
      10_000,
      lifetime.signal,
      (input) => {
        calls.push(
          new URL(String(input)).searchParams.get("location[directory]"),
        );
        return status === undefined
          ? Promise.reject(new TypeError("network error"))
          : Promise.resolve(Response.json(body, { status }));
      },
    );
    try {
      const readers = catalogReaders(() => client);
      for (const kind of ["catalog.agents", "catalog.models"] as const) {
        await assertRejects(() => readers[kind]!(location, lifetime.signal));
        assertEquals(calls.splice(0), [location.directory]);
      }
    } finally {
      lifetime.abort();
      await client.join();
    }
  }
});

Deno.test("CatalogExecutor restarts native reads after stop", async () => {
  const lifetime = new AbortController();
  const location = { directory: "/catalog" };
  let reads = 0;
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    10000,
    lifetime.signal,
    (input) => {
      assertEquals(new URL(String(input)).pathname, "/api/command");
      return Promise.resolve(Response.json({
        location,
        data: [{ name: `command-${++reads}` }],
      }));
    },
  );
  const executor = new CatalogExecutor(() => client, cfg().digest, 2);
  const read = () =>
    executor.read("catalog.commands", location, {
      owner: "test",
      priority: "user",
    });
  try {
    assertEquals((await read()).map(({ name }) => name), ["command-1"]);
    await executor.stop();
    await assertRejects(read, DOMException);
    assertEquals(reads, 1);

    executor.start();
    assertEquals((await read()).map(({ name }) => name), ["command-2"]);
  } finally {
    await executor.stop();
    lifetime.abort();
    await client.join();
  }
});

Deno.test("V2 held model catalog does not block native digest source proof", async () => {
  const admission = new ReadAdmission();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const proof = new AbortController();
  const lanes: (NativeReadLane | undefined)[] = [];
  const nativeModel = model();
  const location = { directory: "/catalog" };
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    10000,
    lifetime.signal,
    async (input) => {
      switch (new URL(String(input)).pathname) {
        case "/api/model":
          started.resolve();
          await release.promise;
          return Response.json({ location, data: [nativeModel] });
        case "/api/provider":
          return Response.json({ location, data: [provider] });
        case "/api/model/default":
          return Response.json({ location, data: nativeModel });
        case "/api/config":
          return Response.json(config);
        case "/api/project":
          return Response.json([]);
        default:
          throw new Error(`Unexpected native read: ${input}`);
      }
    },
    (signal, lane) => {
      lanes.push(lane);
      return admission.acquire(signal, true, undefined, lane);
    },
  );
  const reading = catalogReaders(() => client)["catalog.models"]!(
    location,
    lifetime.signal,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      started.promise,
      reading.then(() => {
        throw new Error("Model catalog finished without a held native read");
      }),
    ]);
    timer = setTimeout(
      () => proof.abort(new Error("Source proof was blocked")),
      5000,
    );
    // This is the default-lane project identity read used by digest source proof.
    assertEquals(
      await client.read(
        (api) => api.project.list({ archived: true }, { signal: proof.signal }),
        proof.signal,
        "interactive",
      ),
      [],
    );
    release.resolve();
    const catalog = await reading;
    assertEquals(catalog.providers[0].models[0].contextLimit, 200000);
    assertEquals(lanes, [
      "isolated",
      "interactive",
      "isolated",
      "isolated",
      "isolated",
    ]);
  } finally {
    clearTimeout(timer);
    release.resolve();
    lifetime.abort();
    await reading.catch(() => {});
    await client.join();
  }
});

Deno.test("V2 catalogs preserve IDs and allowlist metadata instead of native request/config bodies", () => {
  const agents = mapAgents(
    (["primary", "subagent", "all"] as const).map((mode, i) => ({
      id: `id-${i}`,
      name: `Display ${i}`,
      mode,
      hidden: false,
      permissions: [],
      request: { headers: { secret: "do-not-expose" }, settings: {}, body: {} },
      model: { providerID: "provider", id: "model", variant: "high" },
      color: "primary",
    } satisfies NativeAgent)),
  );
  assertEquals(
    agents.map((agent) => [agent.id, agent.name, agent.primary, agent.mention]),
    [["id-0", "Display 0", true, false], ["id-1", "Display 1", false, true], [
      "id-2",
      "Display 2",
      true,
      true,
    ]],
  );
  assertEquals(agents[0].model, { provider: "provider", model: "model" });
  assertEquals(agents[0].variant, "high");
  assertEquals(agents[0].color, "accent");
  assertFalse(JSON.stringify(agents).includes("do-not-expose"));
  const hidden = mapAgents([
    {
      id: "hidden",
      name: "Hidden",
      mode: "all",
      hidden: true,
      color: "#f0a",
      permissions: [],
      request: { headers: {}, settings: {}, body: {} },
    } satisfies NativeAgent,
  ])[0];
  assertFalse(hidden.primary);
  assertFalse(hidden.mention);
  assertEquals(hidden.color, "#f0a");
  assertFalse(JSON.stringify(mapConfig(config)).includes("do-not-expose"));
  assertEquals(mapConfig(config)[1], {
    type: "document",
    path: "/config/opencode.json",
    order: 1,
    model: { provider: "provider", model: "model" },
    variant: "high",
  });
});
Deno.test("V2 model prices keep all tiers, known zero, unknown and applied/configured provenance through chunking", () => {
  const tiered = model("tiered", [zero, {
    ...zero,
    tier: { type: "context", size: 200000 },
    input: 2,
  }]);
  const base = model("model", [zero]);
  const unknown = model("unknown");
  const invalid = model("invalid", [{ ...zero, input: Number.NaN }]);
  const catalog = mapModels(
    [base, tiered, unknown, invalid, { ...model("disabled"), enabled: false }, {
      ...model("image"),
      type: "image",
    }],
    [provider],
    base,
    config,
  );
  const [free, paid, unpriced, bad] = catalog.providers[0].models;
  assertEquals(catalog.defaultState, "configured");
  assertEquals(catalog.defaultVariant, "high");
  assertEquals(free.free, true);
  assertEquals(free.cost, zero);
  assertEquals(paid.free, false);
  assertEquals(paid.cost, undefined);
  assertEquals(paid.costs, tiered.cost);
  assertEquals(unpriced.free, null);
  assertEquals(bad.free, null);
  assertEquals(free.variants, ["high"]);
  assertEquals(free.contextLimit, 200000);
  assertEquals(free.provenance, [{ source: "native" }, {
    source: "configuration",
    path: "/config/opencode.json",
    order: 1,
  }]);
  assertFalse(JSON.stringify(catalog).includes("do-not-expose"));
  assertFalse(JSON.stringify(catalog).includes("secret-package"));
  assertEquals(roundTripModelCatalog(catalog), catalog);
  assertEquals(mapModels([base], [provider], base, []).defaultState, "applied");
  assertEquals(
    mapModels([base], [provider], undefined, config).defaultState,
    "unknown",
  );
});
Deno.test("V2 command collisions retain native names and distinct skill identities", () => {
  const commands = mapCommands([{ name: "same", description: "native" }]);
  const skills = mapSkills([{
    id: "skill-id",
    name: "same",
    path: "/skills/same",
    content: "do-not-expose",
  }, {
    id: "other-id",
    name: "Other name",
    path: "/skills/other",
    content: "do-not-expose",
  }]);
  const merged = mergeCommands(commands, skills);
  assertEquals(merged[0], {
    name: "same",
    description: "native",
    aliases: [],
    source: "unknown",
    priority: 20,
  });
  const retained = merged.filter((command) => command.source === "skill");
  assertEquals(retained.map((skill) => skill.skillID), [
    "skill-id",
    "other-id",
  ]);
  assertEquals(retained.map((skill) => skill.name), ["same", "Other name"]);
  assert(retained.every((skill) => skill.source === "skill"));
  assertFalse(JSON.stringify(skills).includes("do-not-expose"));
});

Deno.test("V2 partial integration rows cannot poison other provider/model pairs", () => {
  const partial = {
    id: "claude-agent",
    activation: "new-native-activation",
  } as unknown as NativeProvider;
  const opus = {
    ...model("opus"),
    providerID: "claude-agent",
    cost: undefined,
    limit: undefined,
    time: { released: Number.MAX_SAFE_INTEGER },
    variants: [{ id: "high" }, null],
  } as unknown as NativeModel;
  const fullyKnown = model("opus", [zero]);
  const catalog = mapModels(
    [opus, fullyKnown, fullyKnown],
    [partial, provider, provider],
    opus,
    [],
  );
  assertEquals(roundTripModelCatalog(catalog), catalog);
  assertEquals(catalog.default, { provider: "claude-agent", model: "opus" });
  assertEquals(catalog.providers.map((p) => [p.id, p.name, p.availability]), [
    ["claude-agent", "claude-agent", undefined],
    ["provider", "Provider", "automatic"],
  ]);
  assertEquals(catalog.providers[0].models[0].variants, ["high"]);
  assertEquals(catalog.providers[0].models[0].free, null);
  assertEquals(catalog.providers[1].models[0].free, true);
});

Deno.test("V2 findFiles uses native /api/fs/find without triggering a full catalog.files walk", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    10_000,
    controller.signal,
    (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/api/fs/find") {
        return Promise.resolve(Response.json({
          location: { directory: "/repo" },
          data: [
            { path: "src/app-extra.ts", type: "file" },
            { path: "src/app.ts", type: "file" },
            { path: ".git/config", type: "file" },
            { path: "src/other.ts", type: "file" },
          ],
        }));
      }
      throw new Error(`Unexpected native call: ${url.pathname}`);
    },
  );
  const catalogs = new V2Catalogs(
    () => client,
    () => Promise.resolve("/repo"),
    {
      idlems: 1000,
      parallel: 1,
      background: false,
      batch: 100,
      slicems: 8,
      cpu: 1,
      memoryreserve: 0,
      maxpending: 2,
      publishrows: 64,
      retryms: 10,
      busyms: 100,
    },
    { pending: 64, concurrency: 2, requestms: 5000 },
    () => {},
  );
  try {
    const found = await catalogs.files.findFiles(
      "opcv2-ses_1",
      "src/app.ts",
      controller.signal,
    );
    assertEquals(found, [{ path: "src/app.ts", directory: false }]);
    assertEquals(calls, ["/api/fs/find"]);
  } finally {
    controller.abort();
    await catalogs.stop();
    await client.join();
  }
});

test("V2 excludes Git-ignored directories before requesting descendants", async () => {
  const directory = await tempDir("catalog-ignore-");
  await Deno.mkdir(directory + "/pruned");
  const calls: string[] = [];
  const { signal } = new AbortController();
  const location = { directory };
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    10000,
    signal,
    (input) => {
      const url = new URL(String(input));
      assertEquals(url.pathname, "/api/fs/list");
      const path = url.searchParams.get("path") ?? "";
      calls.push(path);
      return Promise.resolve(Response.json({
        location,
        data: path ? [] : [
          { path: ".git", type: "directory" },
          { path: "pruned", type: "directory" },
          { path: "visible", type: "file" },
        ],
      }));
    },
  );
  function filesWith(facet?: Parameters<typeof catalogReaders>[2]) {
    const reader =
      catalogReaders(() => client, undefined, facet)["catalog.files"];
    return new CatalogFiles(
      directory,
      {
        async read<K extends keyof NativeCatalogReads>(
          kind: K,
          input: NativeCatalogReads[K]["input"],
          { signal: request }: { signal?: AbortSignal },
        ): Promise<NativeCatalogReads[K]["result"]> {
          assertEquals(kind, "catalog.files");
          const result = await reader(
            input as { directory: string; path: string },
            request!,
          );
          return result as NativeCatalogReads[K]["result"];
        },
        release() {},
      },
      "test",
      10,
    );
  }
  const filtered = await filesWith({
    ignored(input, call) {
      call.signal.throwIfAborted();
      assertEquals(input, { path: directory, entries: ["pruned/", "visible"] });
      return Promise.resolve({ ignored: ["pruned/"] });
    },
  }).read(signal);
  assertEquals(filtered.map(({ path }) => path), ["visible"]);
  assertEquals(calls.splice(0), [""]);
  const unfiltered = await filesWith().read(signal);
  assertEquals(unfiltered.map(({ path }) => path), ["pruned", "visible"]);
  assertEquals(calls, ["", "pruned"]);
});
