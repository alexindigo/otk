// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { PermissionRequest } from "@otk/protocol";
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
import { resources, test } from "../../support/resources.ts";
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

// These cases deliberately send frames only after native readiness. They cover
// the live parser's backpressure, not the separate bootstrap replay path above.
const livePacketID = (id: string) => `opcv1-packet-${id}`;
function liveFrame(type: string, properties = {}) {
  const raw = JSON.stringify({
    directory: "/project",
    payload: { type, properties },
  });
  return { text: `data: ${raw}\n\n`, bytes: raw.length * 2 };
}

function liveCreate(id: string, parent?: string, padding = "") {
  return liveFrame("session.created", {
    info: {
      id: `packet-${id}`,
      ...(parent && { parentID: `packet-${parent}` }),
      projectID: "project",
      directory: "/project",
      title: id,
      time: { created: 1, updated: 1 },
    },
    padding,
  });
}

function liveAsk(id: string) {
  return liveFrame("permission.asked", {
    id: "perm-exact",
    sessionID: `packet-${id}`,
    permission: "external_directory",
    patterns: ["/outside/one", "/outside/two"],
    always: ["/outside/*"],
    metadata: {},
    tool: { callID: "call-exact", messageID: "message-exact" },
  });
}

async function livePacketFixture() {
  const root = await fixture(), config = cfg(), index = new IndexStore();
  config.harness.db = join(root, "native.db");
  const store = await openApplicationDurableStore({
    statePath: root,
    busyms: 0,
    reads: (q) => ({
      ownership: sessionOwnershipReads(q),
      finishes: new Finishes(q),
    }),
  });
  resources().defer("live packet store", () => store.close());
  const owners = workerOwnership(store, () => {});
  const reached = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const initialRead = Promise.withResolvers<void>();
  const packets: string[][] = [], order: string[] = [];
  const creates = new Set<string>();
  const asks: { id: string; request: PermissionRequest }[] = [];
  const publicationWaits = new Map<string, PromiseWithResolvers<void>>();
  function recordPublication(key: string): void {
    order.push(key);
    publicationWaits.get(key)?.resolve();
    publicationWaits.delete(key);
  }
  function waitPublication(key: string): Promise<void> {
    if (order.includes(key)) return Promise.resolve();
    const wait = publicationWaits.get(key) ?? Promise.withResolvers<void>();
    publicationWaits.set(key, wait);
    return wait.promise;
  }
  let pulls = 0;
  let nextRead: PromiseWithResolvers<void> | undefined;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  bindWorkerHistory(
    index,
    {
      async execute(command, lane) {
        let held = false;
        if (command.name === "startupHistory") {
          const ids = command.input.rows.map(({ id }) => id);
          if (ids.some((id) => id.startsWith("opcv1-packet-"))) {
            assertEquals(lane, "interactive");
            packets.push(ids);
            order.push(`write:${ids.join(",")}`);
            held = packets.length === 1;
          }
        }
        if (held) {
          reached.resolve();
          await commit.promise;
        }
        const result = await store.execute(command, lane);
        if (held) {
          committed.resolve();
          await acknowledge.promise;
        }
        return result;
      },
    },
    owners,
    store.read.finishes,
  );
  index.observe((row) => {
    if (!row.id.startsWith("opcv1-packet-") || creates.has(row.id)) return;
    creates.add(row.id);
    recordPublication(`create:${row.id}`);
  });
  const publication = testPublication(config.messages);
  const adapter = new OpencodeV1Adapter(
    config,
    publication,
    (input, options) => {
      const path = new URL(String(input)).pathname;
      if (path === "/global/health") {
        return Promise.resolve(Response.json({ version: "1.19.3" }));
      }
      if (path === "/global/event") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            options?.signal?.addEventListener("abort", () => {
              aborted.resolve();
              try {
                controller.close();
              } catch { /* stream already retired */ }
            }, { once: true });
            controller.enqueue(
              encoder.encode(liveFrame("server.connected").text),
            );
          },
          pull() {
            pulls++;
            initialRead.resolve();
            nextRead?.resolve();
            nextRead = undefined;
          },
        }, { highWaterMark: 0 });
        return Promise.resolve(new Response(body));
      }
      return Promise.resolve(
        Response.json(path === "/session/status" ? {} : []),
      );
    },
  );
  const instance = InstanceRegistry.standalone(adapter).default;
  resources().defer("live packet instance", () => {
    commit.resolve();
    acknowledge.resolve();
    return instance.stop();
  });
  await within(startInstance(instance, index, owners, {
    broadcast() {},
    // The adapter owns publication.bind; observe the actual routed output.
    content(id, op) {
      if (op.op !== "permission.upsert") return;
      asks.push({ id, request: op.request });
      recordPublication(`ask:${op.request.id}`);
    },
    publishHarness() {},
    transcriptInvalidated() {},
    connection() {},
    instanceConnection(_id, state) {
      if (state === "connected") ready.resolve();
    },
  }));
  await within(Promise.all([ready.promise, initialRead.promise]));
  return {
    index,
    owner: instance.descriptor.id,
    packets,
    order,
    creates,
    asks,
    waitPublication,
    reached: reached.promise,
    committed: committed.promise,
    aborted: aborted.promise,
    pulls: () => pulls,
    commit: () => commit.resolve(),
    acknowledge: () => acknowledge.resolve(),
    stop: () => instance.stop(),
    end(frame: ReturnType<typeof liveFrame>) {
      stream.enqueue(encoder.encode(frame.text));
      stream.close();
    },
    storedOwner: (id: string) => store.read.ownership.get(id),
    claimForeign: (ids: string[]) =>
      store.execute({
        name: "sessionOwners.claim",
        input: { instance: "foreign", ids, firstSeen: 1 },
      }),
    send(...frames: ReturnType<typeof liveFrame>[]) {
      // The next pull observes transport read-ahead, not publication.
      assertEquals(nextRead, undefined);
      const drained = nextRead = Promise.withResolvers<void>();
      stream.enqueue(encoder.encode(frames.map(({ text }) => text).join("")));
      return drained.promise;
    },
  };
}

test("V1 live ownership packets publish ordered creates before an exact permission barrier", async function permissionBarrier() {
  const f = await livePacketFixture();
  const [z, a, y, b] = ["z", "a", "y", "b"].map(livePacketID);
  const drained = f.send(
    liveCreate("z"),
    liveCreate("a"),
    liveAsk("a"),
    liveCreate("y"),
    liveCreate("b"),
  );
  await within(f.reached);
  assertEquals(f.packets, [[z, a]]);
  assertEquals(f.storedOwner(z), undefined);
  f.commit();
  await within(f.committed);
  assertEquals(f.storedOwner(z), f.owner);
  assertEquals(f.storedOwner(a), f.owner);
  assertEquals(f.index.snapshotEntry(z), undefined);
  assertEquals(f.index.snapshotEntry(a), undefined);
  assertEquals(f.order, [`write:${z},${a}`]);
  assertEquals(f.asks, []);

  f.acknowledge();
  await within(Promise.all([
    drained,
    f.waitPublication("ask:perm-exact"),
    f.waitPublication(`create:${b}`),
  ]));
  assertEquals(f.packets, [[z, a], [y, b]]);
  assertEquals(f.order, [
    `write:${z},${a}`,
    `create:${z}`,
    `create:${a}`,
    "ask:perm-exact",
    `write:${y},${b}`,
    `create:${y}`,
    `create:${b}`,
  ]);
  assertEquals(f.asks.length, 1);
  const { time, ...request } = f.asks[0].request;
  assert(Number.isFinite(time) && time > 0);
  assertEquals(f.asks[0].id, a);
  assertEquals(request, {
    id: "perm-exact",
    sessionID: a,
    kind: "external_directory",
    title: "external_directory",
    patterns: ["/outside/one", "/outside/two"],
    alwaysPatterns: ["/outside/*"],
    toolCall: "call-exact",
    detail: { kind: "generic", summary: "/outside/one, /outside/two" },
  });
});

test("V1 live ownership packets apply mixed child and parent verdicts in source order", async function mixedVerdicts() {
  const f = await livePacketFixture();
  const [first, foreignChild, rejected, foreignParent, last, ourParent] = [
    "first",
    "foreign-child",
    "rejected",
    "foreign-parent",
    "last",
    "our-parent",
  ].map(livePacketID);
  const drained = f.send(
    liveCreate("first"),
    liveCreate("foreign-child", "unused-parent"),
    liveCreate("rejected", "foreign-parent"),
    liveCreate("last", "our-parent"),
  );
  await within(f.reached);
  assertEquals(f.packets, [[first, foreignChild, rejected, last]]);
  // Create the conflicts after planning, so the transaction must return a
  // mixed verdict rather than the read view filtering the rejected rows early.
  await within(f.claimForeign([foreignChild, foreignParent]));
  f.commit();
  await within(f.committed);
  assertEquals([...f.creates], []);
  f.acknowledge();
  await within(Promise.all([drained, f.waitPublication(`create:${last}`)]));
  assertEquals([...f.creates], [first, last]);
  assertEquals(f.index.snapshotEntry(foreignChild), undefined);
  assertEquals(f.index.snapshotEntry(rejected), undefined);
  assertEquals(f.index.snapshotEntry(last)?.parentID, ourParent);
  assertEquals(f.storedOwner(first), f.owner);
  assertEquals(f.storedOwner(last), f.owner);
  assertEquals(f.storedOwner(ourParent), f.owner);
  assertEquals(f.storedOwner(foreignChild), "foreign");
  assertEquals(f.storedOwner(foreignParent), "foreign");
  assertEquals(f.storedOwner(rejected), undefined);
  assertEquals(f.storedOwner(livePacketID("unused-parent")), undefined);
});

test("V1 live ownership packets flush an idle singleton without more stream traffic", async function idleSingleton() {
  const f = await livePacketFixture(), id = livePacketID("only");
  const drained = f.send(liveCreate("only"));
  await within(f.reached);
  assertEquals(f.packets, [[id]]);
  assertEquals([...f.creates], []);
  f.commit();
  await within(f.committed);
  f.acknowledge();
  await within(Promise.all([drained, f.waitPublication(`create:${id}`)]));
  assertEquals([...f.creates], [id]);
});

test("V1 reads split chunks during a held live write and drains the final chunk at EOF", async function splitPacketEOF() {
  const f = await livePacketFixture();
  const [first, second, last] = ["first", "second", "last"].map(livePacketID);
  await within(Promise.all([f.send(liveCreate("first")), f.reached]));
  // The next pull proves the second chunk was parsed while the first write
  // was held. Close with another chunk still owed to the parser.
  await within(f.send(liveCreate("second")));
  f.end(liveCreate("last"));
  f.commit();
  await within(f.committed);
  assertEquals(f.packets, [[first]]);
  assertEquals([...f.creates], []);

  f.acknowledge();
  await within(Promise.all([f.waitPublication(`create:${last}`), f.aborted]));
  assertEquals(f.packets, [[first], [second, last]]);
  assertEquals([...f.creates], [first, second, last]);
});

test("V1 live ownership packets discard publication and their permission tail on cancellation", async function cancelPacket() {
  const f = await livePacketFixture();
  const [a, b] = ["a", "b"].map(livePacketID);
  void f.send(liveCreate("a"), liveCreate("b"), liveAsk("b"));
  await within(f.reached);
  f.commit();
  await within(f.committed);
  const stopping = f.stop();
  await within(f.aborted);
  f.acknowledge();
  await within(stopping);
  assertEquals(f.packets, [[a, b]]);
  assertEquals(f.storedOwner(a), f.owner);
  assertEquals(f.storedOwner(b), f.owner);
  assertEquals([...f.creates], []);
  assertEquals(f.asks, []);
});

// Exercise each existing bootstrap bound separately; the live packet must
// respect both even when an entire over-limit run arrives in one read.
const packetRowsLimit = 128, packetTextLimit = 4 * 1024 * 1024;
for (const limit of ["rows", "text"] as const) {
  test(`V1 live ownership packets enforce the ${limit} limit and pause reads until ack`, async function boundedPacket() {
    const f = await livePacketFixture();
    const names = Array.from(
      { length: limit === "rows" ? packetRowsLimit + 1 : 3 },
      (_, i) => `row-${i}`,
    );
    const ids = names.map(livePacketID);
    const padding = limit === "text" ? "x".repeat(800 * 1024) : "";
    const frames = names.map((id) => liveCreate(id, undefined, padding));
    const sizes = new Map(ids.map((id, i) => [id, frames[i].bytes]));
    const pulls = f.pulls();
    const drained = f.send(...frames);
    await within(f.reached);
    assert(f.packets[0].length > 1);
    f.commit();
    await within(f.committed);
    assertEquals(f.pulls(), pulls);
    assertEquals(f.packets.length, 1);
    assertEquals([...f.creates], []);
    f.acknowledge();
    await within(Promise.all([
      drained,
      f.waitPublication(`create:${ids.at(-1)}`),
    ]));

    assert(f.packets.length > 1);
    assertEquals(f.packets.flat(), ids);
    for (const packet of f.packets) {
      assert(packet.length <= packetRowsLimit);
      assert(
        packet.reduce((bytes, id) => bytes + sizes.get(id)!, 0) <=
          packetTextLimit,
      );
    }
    assertEquals([...f.creates], ids);
  });
}
