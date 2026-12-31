// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { InstanceID, SessionID } from "@otk/contract";
import { registration } from "../registration.ts";
import { hostContractAdapter } from "../../../core/reports/host.ts";
import { TranscriptPublication } from "../../../core/transcript-publication.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { test } from "../../../tests/support/resources.ts";

test("registered V1 answers native session and message reads through the host", async function testV1Registration() {
  const settings = cfg();
  settings.harness.db = join(await fixture(), "missing.db");
  const id = "opcv1-hosted" as SessionID;
  const connected = Promise.withResolvers<void>();
  const raw = {
    id: "hosted",
    title: "Native title",
    directory: "/hosted",
    projectID: "p",
    time: { created: 1, updated: 2 },
    version: "1.19.3",
  };
  const backend = registration(settings, function native(url, init) {
    const path = new URL(String(url)).pathname;
    switch (path) {
      case "/global/health":
        return Promise.resolve(Response.json({ version: "1.19.3" }));
      case "/global/event":
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(stream) {
                stream.enqueue(
                  new TextEncoder().encode(
                    'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                  ),
                );
                init?.signal?.addEventListener("abort", () => {
                  try {
                    stream.close();
                  } catch { /* closed */ }
                }, { once: true });
              },
            }),
          ),
        );
      case "/experimental/session":
        return Promise.resolve(Response.json([raw]));
      case "/permission":
      case "/question":
      case "/session/hosted/message":
        return Promise.resolve(Response.json([]));
      case "/experimental/resource":
        return Promise.resolve(Response.json({
          docs: {
            name: "Docs",
            description: "Start here",
            uri: "guide://getting-started",
            client: "docs",
          },
        }));
      case "/agent":
        return Promise.resolve(Response.json([
          { name: "build", mode: "primary", color: "primary", variant: "fast" },
          { name: "search", mode: "subagent", color: "#abcdef" },
          { name: "internal", mode: "all", hidden: true },
        ]));
      case "/session/status":
        return Promise.resolve(Response.json({}));
      case "/session/hosted":
        return Promise.resolve(Response.json(raw));
      default:
        throw new Error(`Unexpected native route: ${path}`);
    }
  });
  const host = hostContractAdapter({
    registration: backend,
    environment: { id: "host", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication(settings.messages),
    adapter(report) {
      return backend.create({
        instanceID: "host" as InstanceID,
        report,
        log() {},
      });
    },
    bridgeDeps: {
      now: Date.now,
      diagnostic() {},
      recoveryPolicy: settings.messages,
    },
  });
  assertEquals(backend.supportsSettlement, true);
  assertEquals(host.core.supportsSettlement, true);
  const index = new IndexStore();
  await host.core.start({
    index,
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexReset(rows) {
      index.resetMetadata(rows);
    },
    indexUpsert(row) {
      index.upsertMetadata(row);
    },
    indexRemove(key) {
      index.remove(key);
    },
    bootstrapComplete() {},
    content() {},
    invalidate() {},
  });
  try {
    await connected.promise;
    assertEquals(host.core.version, "1.19.3");
    assertEquals((await host.core.getSession(id)).title, raw.title);
    assertEquals((await host.core.listMessages(id, {})).items, []);
    assertEquals(await host.capabilities.resources!.listResources(id), [{
      name: "Docs",
      description: "Start here",
      uri: "guide://getting-started",
      mime: "text/plain",
      server: "docs",
    }]);
    const agents = host.capabilities.agents!;
    assertEquals(
      (await agents.listAgents(id, true)).map(({ name, color, variant }) => ({
        name,
        color,
        variant,
      })),
      [
        { name: "build", color: "accent", variant: "fast" },
      ],
    );
    assertEquals(
      (await agents.listAgents(id)).map(({ name, color }) => ({ name, color })),
      [
        { name: "search", color: "#abcdef" },
      ],
    );
  } finally {
    await host.core.stop();
  }
});

test("duplicate V1 start rejects without stopping the active run", async function testDuplicateV1StartPreservesActiveRun() {
  const settings = cfg();
  settings.harness.db = join(await fixture(), "missing.db");
  const raw = {
    id: "hosted",
    title: "Native title",
    directory: "/hosted",
    projectID: "p",
    time: { created: 1, updated: 2 },
    version: "1.19.3",
  };
  let closedStreams = 0;
  const backend = registration(settings, function native(url, init) {
    const path = new URL(String(url)).pathname;
    switch (path) {
      case "/global/health":
        return Promise.resolve(Response.json({ version: "1.19.3" }));
      case "/global/event":
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(stream) {
                stream.enqueue(
                  new TextEncoder().encode(
                    'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                  ),
                );
                init?.signal?.addEventListener("abort", () => {
                  try {
                    stream.close();
                  } catch { /* closed */ }
                }, { once: true });
              },
            }),
          ),
        );
      case "/experimental/session":
        return Promise.resolve(Response.json([raw]));
      case "/permission":
      case "/question":
      case "/session/hosted/message":
        return Promise.resolve(Response.json([]));
      case "/session/status":
        return Promise.resolve(Response.json({}));
      case "/session/hosted":
        return Promise.resolve(Response.json(raw));
      default:
        return Promise.resolve(Response.json([]));
    }
  });
  let streamSeq = 0;
  const adapter = backend.create({
    instanceID: "host" as InstanceID,
    report: {
      open: () => ({ stream: `s-${++streamSeq}` as never }),
      close: () => {
        closedStreams++;
      },
      status() {},
      sessions() {},
      projects() {},
      requests() {},
      transcript() {},
    },
    log() {},
  });
  const input = {
    environment: { id: "host", epoch: 1, facets: {} },
    settings: {},
  };
  const call = { signal: new AbortController().signal };
  await adapter.start(input, call);
  try {
    await assertRejects(
      () => adapter.start(input, call),
      Error,
      "already started",
    );
    assertEquals(closedStreams, 0);
  } finally {
    await adapter.stop({ intent: "detach" }, call);
  }
});
