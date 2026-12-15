// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertThrows,
} from "@std/assert";
import { catalogModelCodec } from "@otk/harness";
import {
  Client,
  DirectoryCatalogs,
  type OpencodeV1Config,
} from "@otk/harness-opencode-v1";
import { v1ReadCodecs } from "../../../core/digest/v1-read-codecs.ts";
import { OperationFailure } from "@otk/protocol";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import type { ToWorker } from "../../../core/digest/protocol.ts";
import { cfg } from "../../support/config.ts";
import { bounded, resources, tempDir, test } from "../../support/resources.ts";

Deno.test("model catalog codecs preserve complete metadata in one-row chunks and reject invalid identities", () => {
  const value = {
    default: { provider: "p", model: "m" },
    defaultState: "configured" as const,
    providers: [{
      id: "p",
      name: "Provider",
      models: [{
        id: "m",
        name: "Model",
        variants: ["high"],
        status: "active" as const,
        free: false,
        contextLimit: 100,
      }],
    }],
  };
  const chunks = [...catalogModelCodec.chunks(value, 1)];
  assert(chunks.every((items) => items.length === 1));
  const builder = catalogModelCodec.create();
  for (const items of chunks) builder.append(items);
  assertEquals(builder.finish(), value);
  assertThrows(() =>
    builder.append([{ kind: "provider", id: "p", name: "Duplicate" }])
  );
  assertThrows(() =>
    catalogModelCodec.create().append([{
      kind: "model",
      providerID: "missing",
      model: value.providers[0].models[0],
    }])
  );
});

function origin(
  label: string,
  handler: (request: Request) => Response | Promise<Response>,
): string {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    handler,
  );
  resources().defer(label, () => server.shutdown());
  return `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
}

for (const held of [false, true]) {
  test(`V1 model consumer promotes the same ${held ? "native-held" : "queued"} worker read`, async () => {
    const statePath = await tempDir("digest-model-warm-");
    const directory = "/model-warm";
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    const native: string[] = [];
    const handle = async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/global/health") {
        return Response.json({ healthy: true });
      }
      if (url.searchParams.get("directory") !== directory) {
        return Response.json([]);
      }
      if (url.pathname === "/config/providers") {
        native.push(url.pathname);
        started.resolve();
        await release.promise;
        return Response.json({
          providers: [{
            id: "fixture",
            name: "Canonical provider",
            models: {
              model: {
                id: "model",
                name: "Canonical model",
                status: "active",
              },
            },
          }],
        });
      }
      native.push(url.pathname);
      return Response.json({ model: "fixture/model" });
    };
    // Keep the promotion assertions independent of origin; the tests below
    // distinguish which endpoint actually receives the request.
    const url = origin("serving promotion fixture HTTP", handle);
    const modelcatalogurl = origin("companion promotion fixture HTTP", handle);
    const OriginalWorker = globalThis.Worker;
    const sent: { t: string; id: number; optional?: boolean }[] = [];
    globalThis.Worker = class extends OriginalWorker {
      override postMessage(value: unknown): void {
        const command = value as ToWorker;
        super.postMessage(value);
        if (command.t.startsWith("read")) {
          sent.push({
            t: command.t,
            id: command.id,
            ...(command.t === "read" ? { optional: command.optional } : {}),
          });
          dispatched.resolve();
        }
      }
    };
    const bridge = new DigestBridge({
      statePath,
      provider: "opencode-v1",
      native: {
        harness: {
          url,
          ...{ modelcatalogurl },
          db: statePath + "/absent.db",
          username: "",
          password: "",
          heartbeattimeout: 25,
          reconnectmax: 30,
          requestms: 60000,
        },
        index: { days: 30 },
        attachments: cfg().attachments,
      },
      // A fresh request cannot go quiet within this test's failure bounds.
      policy: { ...cfg().digest, idlems: 60000, cpu: 1, memoryreserve: 0 },
      reads: { "catalog.models": catalogModelCodec },
      publish: () => {},
    });
    const catalogs = new DirectoryCatalogs(bridge, { pending: 16 });
    const lease = catalogs.acquire(directory);
    const workerFence = async () => {
      // Control lane acknowledges worker messages without taking the held I/O.
      const drop = await bridge.admission(
        new AbortController().signal,
        "control",
      );
      drop();
    };
    try {
      bridge.scope("viewer", { sessions: [], pendingPage: true });
      await bridge.start();
      bridge.requested();
      // A queued read now waits for its own native lane, not foreground silence.
      const queued = new AbortController();
      const freeLane = held
        ? undefined
        : await bridge.admission(queued.signal, "isolated");
      resources().defer("queued companion permit", () => freeLane?.());
      const warm = lease.get("models", undefined, "warm");
      void warm.catch(() => {});
      await bounded("model read dispatched", dispatched.promise);
      if (held) {
        await bounded("native model request started", started.promise);
        bridge.requested();
      } else {
        await bounded("worker saw the queued read", workerFence());
        assertEquals(native, []);
      }
      const consumer = lease.get("models");
      void consumer.catch(() => {});
      await bounded("worker saw consumer demand", workerFence());
      freeLane?.();
      await bounded("consumer joined dispatched read", started.promise);
      release.resolve();
      const [warmed, joined] = await bounded(
        "one model read settled for both borrowers",
        Promise.all([warm, consumer]),
      );
      assertEquals(joined, warmed);
      assertEquals(
        joined.providers.map((provider) => [
          provider.name,
          provider.models[0].name,
        ]),
        [["Canonical provider", "Canonical model"]],
      );
      assertEquals(joined.default, { provider: "fixture", model: "model" });
      assertEquals(lease.snapshot().values.models?.revision, 1);
      assertEquals(native, ["/config/providers", "/config"]);
      assertEquals(sent, [
        { t: "read", id: sent[0].id, optional: true },
        { t: "read.promote", id: sent[0].id },
      ]);
    } finally {
      release.resolve();
      lease.release();
      try {
        await catalogs.stop();
      } finally {
        try {
          await bridge.stop();
        } finally {
          globalThis.Worker = OriginalWorker;
        }
      }
    }
  });
}

const directory = "/isolated-models";
const providersPath = "/config/providers";
const configPath = "/config";
const messagesPath = "/session/ses_serving/message";
const skillsPath = "/skill";
const page = [{
  info: {
    id: "msg_serving",
    sessionID: "ses_serving",
    role: "user",
    time: { created: 1 },
  },
  parts: [],
}];
const skill = { name: "serving-skill", description: "From the serving native" };

function modelsResponse(path: string, source: "serving" | "companion") {
  return path === providersPath
    ? Response.json({
      providers: [{
        id: source,
        name: source,
        models: { model: { id: "model", name: "Model", status: "active" } },
      }],
    })
    : Response.json({ model: `${source}/model` });
}

async function isolatedCatalog(
  companionRespond?: (
    url: URL,
    serving: string,
  ) => Response | Promise<Response>,
  servingModelStarted?: () => void,
) {
  const statePath = await tempDir("digest-isolated-models-");
  const servingCalls: [string, string, string | null][] = [];
  const companionCalls: typeof servingCalls = [];
  const record = (calls: typeof servingCalls, request: Request, url: URL) => {
    calls.push([
      request.method,
      url.pathname,
      url.searchParams.get("directory"),
    ]);
  };
  const serving = origin("serving native HTTP", (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/global/health") {
      return Response.json({ healthy: true });
    }
    record(servingCalls, request, url);
    if (url.pathname === providersPath || url.pathname === configPath) {
      servingModelStarted?.();
      // A mistaken fallback is observable, not hidden by a second failure.
      return modelsResponse(url.pathname, "serving");
    }
    if (url.pathname === messagesPath) return Response.json(page);
    if (url.pathname === skillsPath) return Response.json([skill]);
    return new Response(null, { status: 404 });
  });
  const companion = companionRespond && origin("companion HTTP", (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/global/health") {
      return Response.json({ healthy: true });
    }
    record(companionCalls, request, url);
    return companionRespond(url, serving);
  });
  const settings = cfg();
  const native: OpencodeV1Config = {
    harness: {
      ...settings.harness,
      url: serving,
      db: `${statePath}/absent.db`,
      ...(companion ? { modelcatalogurl: companion } : {}),
    },
    index: settings.index,
    attachments: settings.attachments,
  };
  const bridge = new DigestBridge({
    statePath,
    provider: "opencode-v1",
    native,
    policy: { ...settings.digest, cpu: 1, memoryreserve: 0 },
    reads: v1ReadCodecs,
    publish: () => {},
  });
  resources().defer("digest bridge", () => bridge.stop());
  const catalogs = new DirectoryCatalogs(bridge, { pending: 16 });
  resources().defer("directory catalogs", () => catalogs.stop());
  const lease = catalogs.acquire(directory);
  resources().defer("directory lease", () => lease.release());
  // V1's serving client uses the default native permit, not the control lane.
  const client = new Client(
    native.harness,
    fetch,
    undefined,
    (signal, lane) => bridge.admission(signal, lane),
  );
  return { lease, client, servingCalls, companionCalls };
}

test("V1 held companion model read leaves serving messages and catalogs runnable", async () => {
  const started = Promise.withResolvers<"serving" | "companion">();
  const release = Promise.withResolvers<void>();
  const { lease, client, servingCalls, companionCalls } = await isolatedCatalog(
    async (url) => {
      if (url.pathname === providersPath) {
        started.resolve("companion");
        await release.promise;
      }
      return modelsResponse(url.pathname, "companion");
    },
    () => started.resolve("serving"),
  );
  const controller = new AbortController();
  const models = lease.get("models");
  void models.catch(() => {});
  let messageRead: Promise<unknown> | undefined;
  try {
    assertEquals(
      await bounded("first model HTTP dispatch", started.promise),
      "companion",
    );
    messageRead = client.json(messagesPath, {
      lane: "interactive",
      query: { directory, limit: 10 },
      signal: controller.signal,
    });
    assertEquals(
      await bounded("serving message while providers held", messageRead),
      page,
    );
    assertEquals(
      await bounded("serving skills while providers held", lease.get("skills")),
      [skill],
    );
    assertEquals(companionCalls, [["GET", providersPath, directory]]);

    release.resolve();
    const catalog = await bounded("companion model result", models);
    assertEquals(catalog.default, { provider: "companion", model: "model" });
    assertEquals(companionCalls, [
      ["GET", providersPath, directory],
      ["GET", configPath, directory],
    ]);
    assertEquals(servingCalls, [
      ["GET", messagesPath, directory],
      ["GET", skillsPath, directory],
    ]);
  } finally {
    release.resolve();
    controller.abort();
    await messageRead?.catch(() => {});
  }
});

for (
  const scenario of [
    { name: "missing companion configuration" },
    {
      name: "missing companion provider route",
      path: providersPath,
      status: 404,
    },
    { name: "companion provider failure", path: providersPath, status: 503 },
    { name: "companion config failure", path: configPath, status: 503 },
    { name: "companion provider redirect", path: providersPath, status: 307 },
    { name: "companion config redirect", path: configPath, status: 307 },
  ]
) {
  test(`V1 ${scenario.name} rejects models without calling the serving native`, async () => {
    const { lease, servingCalls, companionCalls } = await isolatedCatalog(
      scenario.path
        ? (url, serving) => {
          if (url.pathname !== scenario.path) {
            return modelsResponse(url.pathname, "companion");
          }
          return scenario.status === 307
            ? Response.redirect(
              new URL(url.pathname + url.search, serving).href,
              307,
            )
            : new Response(null, { status: scenario.status });
        }
        : undefined,
    );
    const failure = await bounded(
      "model catalog failure",
      lease.get("models").then(() => undefined, (error: unknown) => error),
    );
    assertEquals(
      servingCalls,
      [],
      "Model discovery must not reach serving native",
    );
    const expected: typeof companionCalls = [];
    if (scenario.path) expected.push(["GET", providersPath, directory]);
    if (scenario.path === configPath) {
      expected.push(["GET", configPath, directory]);
    }
    assertEquals(companionCalls, expected);
    assertInstanceOf(failure, OperationFailure);
    assertEquals(lease.snapshot().values.models?.state, "unavailable");
  });
}
