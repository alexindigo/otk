// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Finishes } from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { startInstance } from "../../../core/service.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { bindWorkerHistory } from "../../../core/storage/history-runtime.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "../../../core/storage/ownership-runtime.ts";
import { OpencodeV1Adapter } from "@otk/harness-opencode-v1";
import { OpencodeV2ServerAdapter } from "@otk/harness-opencode-v2-server";
import { cfg, fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { testPublication } from "../../support/transcript-publication.ts";

async function within<T>(work: Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(3000);
  const timedOut = Promise.withResolvers<never>();
  const fail = () => timedOut.reject(new Error("Live index witness stalled"));
  signal.addEventListener("abort", fail);
  try {
    return await Promise.race([work, timedOut.promise]);
  } finally {
    signal.removeEventListener("abort", fail);
  }
}

test("V1 buffered first owner and its permission precede native-ready after worker ack", async function replayFirstOwner() {
  const root = await fixture();
  const config = cfg();
  config.harness.db = join(root, "native.db");
  const index = new IndexStore();
  const store = await openApplicationDurableStore({
    statePath: root,
    busyms: 0,
    reads: (q) => ({
      ownership: sessionOwnershipReads(q),
      finishes: new Finishes(q),
    }),
  });
  const ownership = workerOwnership(store, () => {});
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const order: string[] = [];
  const submitted: string[] = [];
  const child = "opcv1-child", parent = "opcv1-parent";
  bindWorkerHistory(
    index,
    {
      async execute(command, lane) {
        if (command.name === "startupHistory") {
          submitted.push(...command.input.rows.map((row) => row.id));
          if (command.input.rows.some((row) => row.id === child)) {
            assertEquals(lane, "interactive");
            reached.resolve();
            await release.promise;
          }
        }
        return await store.execute(command, lane);
      },
    },
    ownership,
    store.read.finishes,
  );
  const publication = testPublication(config.messages);
  const event = (type: string, properties = {}) =>
    `data: ${
      JSON.stringify({ directory: "/project", payload: { type, properties } })
    }\n\n`;
  const session = {
    id: "child",
    parentID: "parent",
    projectID: "project",
    directory: "/project",
    title: "child",
    time: { created: 1, updated: 1 },
  };
  const adapter = new OpencodeV1Adapter(
    config,
    publication,
    (input, options) => {
      const path = new URL(String(input)).pathname;
      if (path === "/global/health") {
        return Promise.resolve(
          Response.json({ version: "1.19.3" }),
        );
      }
      if (path === "/global/event") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            options?.signal?.addEventListener("abort", () => {
              try {
                controller.close();
              } catch { /* stream already retired */ }
            }, { once: true });
            controller.enqueue(new TextEncoder().encode(
              event("server.connected") +
                event("session.created", { info: session }) +
                event("permission.asked", {
                  id: "perm",
                  sessionID: "child",
                  permission: "read",
                  patterns: ["x"],
                  metadata: {},
                  always: [],
                }),
            ));
          },
        });
        return Promise.resolve(new Response(body));
      }
      return Promise.resolve(
        Response.json(path === "/session/status" ? {} : []),
      );
    },
  );
  const instance = InstanceRegistry.standalone(adapter).default;
  index.observe((row) => {
    if (row.id === child && !order.includes("index")) order.push("index");
  });
  publication.bind((id, op) => {
    if (id === child && op.op === "permission.upsert") {
      assertEquals(ownership.get(parent), instance.descriptor.id);
      order.push("permission");
    }
  });
  try {
    await startInstance(instance, index, ownership, {
      broadcast() {},
      content() {},
      publishHarness() {},
      transcriptInvalidated() {},
      connection() {},
      instanceConnection(_id, state) {
        if (state === "connected") {
          order.push("ready");
          ready.resolve();
        }
      },
    });
    await within(reached.promise);
    assertEquals(ownership.get(child), undefined);
    assertEquals(index.snapshotEntry(child), undefined);
    assertEquals(order, []);
    release.resolve();
    await within(ready.promise);
    assertEquals(index.snapshotEntry(child)?.parentID, parent);
    assertEquals(ownership.get(child), instance.descriptor.id);
    assertEquals(submitted, [child]);
    assertEquals(order, ["index", "permission", "ready"]);
  } finally {
    release.resolve();
    await instance.stop();
    await store.close();
  }
});

test("live scope fences late ack, rejects foreign parents and skips owned terminal writes", async function scopedLiveAdmission() {
  const index = new IndexStore();
  const store = await openApplicationDurableStore({
    statePath: await fixture(),
    busyms: 0,
    reads: (q) => ({
      ownership: sessionOwnershipReads(q),
      finishes: new Finishes(q),
    }),
  });
  const owners = workerOwnership(store, () => {});
  const release = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  let live = true, submissions = 0;
  const marks: number[] = [];
  store.read.finishes.listen(({ terminal }) => marks.push(terminal!));
  bindWorkerHistory(
    index,
    {
      async execute(command, lane) {
        submissions++;
        assertEquals(lane, "interactive");
        const result = await store.execute(command, lane);
        if (
          command.name === "startupHistory" &&
          command.input.rows[0]?.id === "retired"
        ) {
          committed.resolve();
          await release.promise;
        }
        return result;
      },
    },
    owners,
    store.read.finishes,
  );
  const admit = index.scoped(
    owners.scope({ instanceID: "ours", generation: 1, active: () => true }),
  ).admitLive!;
  try {
    assertEquals(
      await admit(
        { id: "child", parentID: "parent", terminal: 15 },
        () => true,
      ),
      true,
    );
    assertEquals(owners.get("parent"), "ours");
    assertEquals(store.read.finishes.token("child"), 15);
    assertEquals(admit({ id: "child", terminal: 14 }, () => true), true);
    assertEquals(await admit({ id: "child", terminal: 16 }, () => true), true);
    assertEquals(marks, [15, 16]);
    await store.execute({
      name: "sessionOwners.claim",
      input: { instance: "foreign", ids: ["foreign-parent"], firstSeen: 1 },
    });
    assertEquals(
      admit(
        { id: "conflict", parentID: "foreign-parent", terminal: 17 },
        () => true,
      ),
      false,
    );
    assertEquals(submissions, 2);
    assertEquals(owners.get("conflict"), undefined);
    await assertRejects(async () =>
      await admit({ id: "invalid", terminal: 1.5 }, () => true)
    );
    assertEquals(owners.get("invalid"), undefined);
    const pending = admit({ id: "retired", terminal: 18 }, () => live);
    assert(pending instanceof Promise);
    await within(committed.promise);
    live = false;
    release.resolve();
    assertEquals(await pending, false);
    assertEquals(store.read.finishes.token("retired"), 18);
    assertEquals(marks, [15, 16]);
  } finally {
    release.resolve();
    await store.close();
  }
});

test("V2 buffered terminal joins its real worker before replay content and readiness", async function replayV2Terminal() {
  const root = await fixture(), config = cfg(), index = new IndexStore();
  const release = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const terminal = 42, id = "opcv2-ses_terminal";
  const store = await openApplicationDurableStore({
    statePath: root,
    busyms: 0,
    reads: (q) => ({
      ownership: sessionOwnershipReads(q),
      finishes: new Finishes(q),
    }),
  });
  const owners = workerOwnership(store, () => {});
  const order: string[] = [];
  bindWorkerHistory(
    index,
    {
      async execute(command, lane) {
        if (
          command.name === "startupHistory" &&
          command.input.rows[0]?.terminal === terminal
        ) {
          assertEquals(lane, "interactive");
          reached.resolve();
          await release.promise;
        }
        return await store.execute(command, lane);
      },
    },
    owners,
    store.read.finishes,
  );
  store.read.finishes.listen(() => order.push("finish"));
  index.observe((row) => {
    if (
      row.id === id && row.activity?.terminal === terminal &&
      !order.includes("index")
    ) order.push("index");
  });
  const event = (
    type: string,
    data: Record<string, unknown>,
    created?: number,
  ) => `data: ${JSON.stringify({ type, data, created })}\n\n`;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/info") {
        return Response.json({
          version: "2.2.6",
          pid: 42,
        });
      }
      if (pathname === "/api/session/active") {
        return Response.json({
          data: {},
        });
      }
      if (pathname === "/api/debug/location") return Response.json([]);
      if (pathname === "/api/session/ses_terminal") {
        return Response.json({
          data: {
            id: "ses_terminal",
            title: "Terminal",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: terminal, busy: 2, idle: terminal },
            outcome: "succeeded",
          },
        });
      }
      if (pathname === "/api/session/ses_terminal/message") {
        return Response
          .json({ data: [], cursor: {} });
      }
      if (pathname === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                event("server.connected", {}) +
                  event("session.execution.succeeded", {
                    sessionID: "ses_terminal",
                  }, terminal),
              ));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = join(root, "service.json");
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const adapter = new OpencodeV2ServerAdapter(
    { serviceFile, harness: config.harness, messages: config.messages },
    testPublication(config.messages),
  );
  const receive = adapter.transcript.event.bind(adapter.transcript);
  adapter.transcript.event = async (incoming) => {
    if (incoming.type === "session.execution.succeeded") {
      assertEquals(store.read.finishes.token(id), terminal);
      order.push("transcript-dispatch");
    }
    await receive(incoming);
  };
  const instance = InstanceRegistry.standalone(adapter).default;
  const starting = startInstance(instance, index, owners, {
    broadcast() {},
    content() {},
    connection() {},
    publishHarness() {},
    transcriptInvalidated() {},
    instanceConnection(_id, state) {
      if (state === "connected") order.push("ready");
    },
  });
  void starting.catch(() => {});
  try {
    await within(reached.promise);
    assertEquals(index.snapshotEntry(id), undefined);
    assertEquals(owners.get(id), undefined);
    assertEquals(store.read.finishes.token(id), 0);
    assertEquals(order, []);
    release.resolve();
    await within(starting);
    assertEquals(index.snapshotEntry(id)?.activity?.terminal, terminal);
    assertEquals(order, ["finish", "transcript-dispatch", "index", "ready"]);
  } finally {
    release.resolve();
    await instance.stop();
    await server.shutdown();
    await store.close();
  }
});
