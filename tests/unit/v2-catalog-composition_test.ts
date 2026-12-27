// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { registration } from "@otk/harness-opencode-v2-server";
import type { CatalogAgent, ModelCatalog } from "@otk/protocol";
import {
  CatalogSnapshots,
  catalogSnapshotsMigrations,
  OtkDb,
} from "@otk/store";
import { directoryCatalogSnapshots } from "../../core/reports/catalog-snapshots.ts";
import { cfg } from "../support/config.ts";
import { hostedFixture } from "../support/hosted-registration.ts";
import { bounded, resources, tempDir, test } from "../support/resources.ts";
import { testPublication } from "../support/transcript-publication.ts";

Deno.test("V2 catalogs construct without contacting native data or opening a reader", async () => {
  const settings = cfg();
  const adapter = hostedFixture(
    registration,
    {
      serviceFile: "/unused",
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
    },
    {},
    testPublication(settings.messages),
    undefined,
    () => {},
    () => Promise.reject(new Error("Construction must not read native data")),
  );
  try {
    assertEquals(adapter.capabilities.usage, undefined);
    assert(adapter.native.catalogs?.standalone);
  } finally {
    await adapter.core.stop();
  }
});

Deno.test("a registered native instance owns its catalog readers and exposes its history fallback", async function testNativeCatalogComposition() {
  const settings = cfg();
  const adapter = hostedFixture(
    registration,
    {
      serviceFile: "/unused",
      nativeDbPath: "/native/v2.db",
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
      attachments: settings.attachments,
    },
    {},
    testPublication(settings.messages),
    undefined,
    () => {},
  );
  try {
    assert(adapter.native.catalogs?.standalone);
    assert(adapter.capabilities.history);
  } finally {
    await adapter.core.stop();
  }
});

const instance = "test", directory = "/catalog";
const origin = [{
  source: "configuration",
  path: "/catalog/settings.json",
  order: 1,
}] as const;
const unitCost = { input: 0, output: 0, cache: { read: 0, write: 0 } };
const agents: CatalogAgent[] = [{
  id: "build-id",
  name: "Build",
  description: "Native agent description",
  model: { provider: "fake", model: "scripted" },
  variant: "high",
  color: "accent",
  primary: true,
  mention: false,
}];

function modelCatalog(name: string): ModelCatalog {
  return {
    providers: [
      { id: "empty", name: "No models", availability: "disabled", models: [] },
      {
        id: "fake",
        name: "Provider label",
        provenance: [...origin],
        availability: "enabled",
        models: [{
          id: "scripted",
          name,
          variants: ["high"],
          status: "beta",
          free: null,
          contextLimit: 200_000,
          releaseDate: "2026-12-01",
          cost: unitCost,
          costs: [unitCost, {
            ...unitCost,
            tier: { type: "context", size: 200_000 },
          }],
          provenance: [...origin],
        }],
      },
    ],
    default: { provider: "fake", model: "scripted" },
    defaultState: "configured",
    defaultVariant: "high",
    provenance: [...origin],
  };
}

async function fixture(native: () => Promise<ModelCatalog>) {
  const settings = cfg();
  const root = await tempDir("v2-catalog-snapshots-");
  // Write the same JSON that the existing store accepts before hosting V2.
  const db = new OtkDb(root, [catalogSnapshotsMigrations], { busyms: 1000 });
  resources().defer("catalog snapshot database", () => db.close());
  const store = new CatalogSnapshots(db);
  const cached = modelCatalog("Persisted label");
  store.save(instance, directory, "models", JSON.stringify(cached));
  store.save(instance, directory, "agents", JSON.stringify(agents));
  store.save(
    "other-instance",
    directory,
    "models",
    JSON.stringify(modelCatalog("Other instance")),
  );
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const path = new URL(request.url).pathname;
      switch (path) {
        case "/api/info":
          return Response.json({ version: "2.2.6", pid: 42 });
        case "/api/debug/location":
          return Response.json([]);
        case "/api/session/active":
          return Response.json({ data: {} });
        case "/api/shell":
          return Response.json({ data: [] });
        case "/api/event":
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  resources().defer("native catalog server", () => server.shutdown());
  const serviceFile = `${root}/native-service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const asset = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
    },
    {},
    testPublication(settings.messages),
  );
  const reader = asset.native.catalogs?.standalone;
  assert(reader);
  const realRead = reader.read.bind(reader);
  reader.read = function fixtureRead(kind, input, options) {
    if (kind === "catalog.agents") {
      return Promise.resolve(agents) as ReturnType<typeof realRead>;
    }
    if (kind === "catalog.models") {
      return native() as ReturnType<typeof realRead>;
    }
    return realRead(kind, input, options);
  } as typeof reader.read;
  asset.catalogSnapshots?.(directoryCatalogSnapshots(store, instance));
  resources().defer("hosted catalog adapter", () => asset.core.stop());
  const connected = Promise.withResolvers<void>();
  await asset.core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content() {},
  });
  await bounded("catalog adapter connected", connected.promise);
  const port = asset.capabilities.catalogs;
  assert(port);
  const watch = new AbortController();
  resources().defer("catalog watch", () => watch.abort());
  return { port, watch, store, cached };
}

test("hosted V2 shows the persisted instance catalog without native work", async function persistedFallback() {
  let calls = 0;
  const { port, watch, store, cached } = await fixture(() => {
    calls++;
    return Promise.reject(new Error("Native catalog unavailable"));
  });
  const unavailable = Promise.withResolvers<ModelCatalog | undefined>();
  const initial = await port.watch(directory, ({ values }) => {
    if (values.models?.state === "unavailable") {
      unavailable.resolve(values.models.value);
    }
  }, watch.signal);
  assertEquals(initial.values.agents?.value, agents);
  assertEquals(initial.values.models?.value, cached);
  assertEquals(initial.values.models?.transferState, "refreshing");
  assertEquals(calls, 0);
  const other = await port.watch(`${directory}/other`, () => {}, watch.signal);
  assertEquals(other.values.models?.value, undefined);
  await assertRejects(() => port.refresh(directory, watch.signal, ["models"]));
  assertEquals(calls, 1);
  assertEquals(
    await bounded("catalog refresh failure", unavailable.promise),
    cached,
  );
  assertEquals(
    store.read(instance, directory, "models"),
    JSON.stringify(cached),
  );
});

test("hosted V2 marks models ready and replaces last-good only after native refresh completes", async function nativeReadiness() {
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<ModelCatalog>();
  const refreshed = modelCatalog("Refreshed label");
  const { port, watch, store, cached } = await fixture(() => {
    started.resolve();
    return complete.promise;
  });
  const ready = Promise.withResolvers<ModelCatalog>();
  const initial = await port.watch(directory, ({ values }) => {
    if (values.models?.state === "ready" && values.models.value) {
      ready.resolve(values.models.value);
    }
  }, watch.signal);
  assertEquals(initial.values.models?.state, "digesting");
  assertEquals(initial.values.models?.value, cached);
  let settled = false;
  const refresh = port.refresh(directory, watch.signal, ["models"]).then(() => {
    settled = true;
  });
  try {
    await bounded("native model refresh started", started.promise);
    assertEquals(settled, false);
    assertEquals(
      store.modelLabel([instance], instance, directory, "fake", "scripted"),
      "Persisted label",
    );
  } finally {
    complete.resolve(refreshed);
    await refresh;
  }
  assertEquals(await bounded("hosted ready catalog", ready.promise), refreshed);
  assertEquals(
    store.read(instance, directory, "models"),
    JSON.stringify(refreshed),
  );
  assertEquals(
    store.modelLabel([instance], instance, directory, "fake", "scripted"),
    "Refreshed label",
  );
});

test("hosted V2 answers a demand with its value or published failure without a live watch", async function answersWithoutWatch() {
  let fail = true;
  const native = modelCatalog("Native label");
  const { port, watch } = await fixture(() =>
    fail
      ? Promise.reject(new Error("Native catalog unavailable"))
      : Promise.resolve(native)
  );
  const demand = { kinds: ["models"], intent: "consumer" } as const;
  const failed = await port.answer!(directory, {
    ...demand,
    kinds: [...demand.kinds],
  });
  assertEquals(failed.values.models?.state, "unavailable");
  assert(failed.values.models?.failure);
  fail = false;
  const answered = await port.answer!(directory, {
    ...demand,
    kinds: [...demand.kinds],
  });
  assertEquals(answered.values.models?.state, "ready");
  assertEquals(answered.values.models?.value, native);
  assertEquals(answered.generation, failed.generation);
  assert(answered.revision > failed.revision);
  // A watch that starts later shares the answer's generation and order.
  const later = await port.watch(directory, () => {}, watch.signal);
  assertEquals(later.generation, answered.generation);
  assert(later.revision >= answered.revision);
});
