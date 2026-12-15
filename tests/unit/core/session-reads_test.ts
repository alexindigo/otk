// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { RequestFailure } from "@otk/client";
import { type Harness, HarnessError, type HarnessSink } from "@otk/harness";
import type { IndexMetadata, RpcResult, SessionListPage } from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { bindReportedReads } from "../../../core/reports/reads.ts";
import type { ReportBridge } from "../../../core/reports/bridge.ts";
import { startInstance } from "../../../core/service.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { TranscriptReadRace } from "@otk/harness";
import { cfg, fixture } from "./support.ts";

const directory = "/project";
const id = (name: string) => `tstv1-${name}`;
function row(
  name: string,
  timeUpdated: number,
  parentID?: string,
): IndexMetadata {
  return {
    id: id(name),
    projectID: "project",
    directory,
    title: name,
    parentID,
    timeCreated: 1,
    timeUpdated,
    status: "idle",
    archived: false,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

function backend(name: string, rows: IndexMetadata[]) {
  let sink: HarnessSink;
  const calls: unknown[] = [];
  const session = (key: string) => {
    const found = rows.find((row) => row.id === key);
    if (!found) {
      throw new HarnessError("session", `Native ${name} could not find ${key}`);
    }
    return {
      ...fixturePage(key).session,
      ...found,
      time: { created: found.timeCreated, updated: found.timeUpdated },
    };
  };
  const harness: Harness = {
    core: {
      kind: "fixture",
      version: "1",
      start(target) {
        sink = target;
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions: (key, count) => calls.push(["subscriptions", key, count]),
      identities(keys) {
        calls.push(["identities", ...keys]);
        // Return source order, not request order.
        return Promise.resolve(
          rows.filter(({ id }) => keys.includes(id)).map((
            { id, directory, parentID },
          ) => ({ id, directory, parentID })),
        );
      },
      async getSession(key) {
        calls.push(["get", key]);
        return await Promise.resolve(session(key));
      },
      listChildren: () => Promise.resolve([]),
      listSessions(input) {
        calls.push(["list", input.parentID ?? null, input.before ?? null]);
        const start = input.before ? Number(input.before.split(":").at(-1)) : 0;
        if (input.before && !input.before.startsWith(`${name}:`)) {
          throw new Error(`Foreign cursor: ${input.before}`);
        }
        const limit = input.limit!;
        const filtered = rows.filter((row) =>
          (typeof input.parentID === "string"
            ? row.parentID === input.parentID
            : row.directory === input.directory &&
              (input.parentID !== null || !row.parentID)) &&
          (!input.query || row.title.includes(input.query))
        ).sort((a, b) =>
          b.timeUpdated - a.timeUpdated || (a.id < b.id ? 1 : -1)
        );
        return Promise.resolve({
          items: filtered.slice(start, start + limit),
          older: start + limit < filtered.length
            ? `${name}:${start + limit}`
            : null,
          generation: name,
        });
      },
      async listMessages(key, { before }) {
        calls.push(["messages", key]);
        return await Promise.resolve(
          fixturePage(key, [], before, session(key)),
        );
      },
      async snapshotMessages(key, { before }) {
        calls.push(["snapshot", key]);
        return await Promise.resolve(
          fixturePage(key, [], before, session(key)),
        );
      },
      createSession: () => Promise.reject(new Error("Unexpected creation")),
    },
    capabilities: {},
  };
  return {
    harness,
    calls,
    get sink() {
      return sink;
    },
  };
}

async function settings() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  return config;
}

async function socket(port: number) {
  const client = new WsClient(`http://127.0.0.1:${port}`);
  await client.connect();
  return client;
}

test("a native transcript race settles the read without a public failure", async () => {
  const config = await settings(), item = row("superseded", 1);
  const host = backend("host", [item]);
  const read = host.harness.core.listMessages;
  const version = { generation: 1, revision: 0 };
  const clock = { epoch: "current", seq: 0 };
  host.harness.core.listMessages = (sessionID, options, signal) =>
    options.before
      ? Promise.reject(
        new TranscriptReadRace({ owner: { sessionID }, version, clock }),
      )
      : read(sessionID, options, signal);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    host.sink.indexUpsert(item);
    const client = await socket(app.server.addr.port);
    const result = await client.rpc<RpcResult<"session.messages">>(
      "session.messages",
      {
        sessionID: item.id,
        before: "retired-cursor",
        readOutcome: true,
      },
    );
    assertEquals("kind" in result ? result.kind : undefined, "superseded");
    assertEquals("owner" in result ? result.owner : undefined, {
      instanceID: "host",
      sessionID: item.id,
    });
    assertEquals(result.version, version);
    assertEquals(result.clock, clock);
    assertEquals(
      client.frames.filter((frame) =>
        frame.t === "error" || frame.t === "request.rejected" ||
        frame.t === "request.result" && !frame.outcome.ok
      ),
      [],
    );
  } finally {
    await app.stop();
  }
});

test("a producer reset reaches only its admitted transcript subscriptions", async () => {
  const config = await settings();
  const a = row("owned-a", 1), b = row("owned-b", 1);
  const host = backend("host", [a]), other = backend("other", [b]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    host.sink.indexUpsert(a);
    other.sink.indexUpsert(b);
    const client = await socket(app.server.addr.port);
    for (const sessionID of [a.id, b.id]) {
      client.send({ t: "subscribe", sessionID });
      await client.rpc("session.messages", { sessionID });
    }
    const version = { generation: 2, revision: 0 };
    host.sink.invalidate({ version });
    other.sink.invalidate({ sessionID: a.id, version });
    await client.rpc("session.messages", { sessionID: b.id }); // wire barrier
    assertEquals(
      client.frames.filter((frame) => frame.t === "transcript.invalidated"),
      [
        {
          t: "transcript.invalidated",
          instanceID: "host",
          sessionID: a.id,
          version,
        },
      ],
    );
  } finally {
    await app.stop();
  }
});

test("session reads partition by owner, preserve request order and never probe unknown IDs", async () => {
  const config = await settings();
  const root = row("b", 3),
    helper = { ...row("helper", 4, root.id), directory: "/elsewhere" };
  const host = backend("host", [
    row("a", 2),
    row("c", 1),
    row("missing", 99),
    root,
  ]);
  const other = backend("other", [helper, root]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    host.sink.indexReset([row("a", 2), row("c", 1)]);
    other.sink.indexReset([helper, root]);
    const rpc = app.connections.rpc;
    const rows = await rpc.dispatch("sessions.identities", {
      ids: [id("c"), root.id, id("missing"), id("a"), helper.id],
    }) as RpcResult<"sessions.identities">;
    assertEquals(rows.map((r) => r.id), [id("c"), root.id, id("a"), helper.id]);
    assertEquals(host.calls, [["identities", id("c"), id("a")]]);
    assertEquals(other.calls, [["identities", root.id, helper.id]]);
    assertEquals(rows.at(-1)?.hierarchy?.rootID, root.id);
    assertEquals(
      (await rpc.dispatch("session.get", { sessionID: root.id }) as {
        title: string;
      }).title,
      "b",
    );
    assertEquals(
      (await rpc.dispatch("session.children", {
        sessionID: root.id,
      }) as SessionListPage).items.map((r) => r.id),
      [helper.id],
    );
    const preferred = { directory, preferred: root.id };
    // D103: "I need to be able to close them, and open them."
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: null,
      remembered: "notOpened",
    });
    await rpc.dispatch("sessions.opened", { sessionID: root.id, opened: true });
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: root.id,
      remembered: "selected",
    });
    await rpc.dispatch("sessions.opened", {
      sessionID: root.id,
      opened: false,
    });
    assertEquals(await rpc.dispatch("navigation.default", preferred), {
      destination: null,
      remembered: "closed",
    });
    await rpc.dispatch("sessions.opened", { sessionID: root.id, opened: true });
    assertEquals(
      (await rpc.dispatch("session.messages", { sessionID: root.id }) as {
        sessionID: string;
      }).sessionID,
      root.id,
    );
    assertEquals(
      (await rpc.dispatch("history.messages", { sessionID: root.id }) as {
        sessionID: string;
      }).sessionID,
      root.id,
    );
    assertEquals(
      (await rpc.dispatch("tasks.promote", { sessionID: helper.id }) as {
        sessions: string[];
      }).sessions,
      [root.id],
    );
    assert(
      other.calls.some((call) =>
        JSON.stringify(call) === JSON.stringify(["messages", root.id])
      ),
    );
    assert(
      other.calls.some((call) =>
        JSON.stringify(call) === JSON.stringify(["snapshot", root.id])
      ),
    );
    await assertRejects(() =>
      rpc.dispatch("session.get", { sessionID: id("missing") })
    );
    assertEquals(host.calls, [["identities", id("c"), id("a")]]);
  } finally {
    await app.stop();
  }
});

test("directory pages merge opaque owner cursors, including ties and partially consumed pages", async () => {
  const config = await settings();
  const host = backend("host", [
    row("a", 8),
    row("z", 7),
    row("x", 6),
    row("b", 5),
    row("last", 1),
  ]);
  const other = backend("other", [
    row("y", 7),
    row("c", 4),
    row("d", 3),
    row("e", 2),
  ]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    const rpc = app.connections.rpc;
    const list = (before?: string) =>
      rpc.dispatch("sessions.list", { directory, limit: 2, before }) as Promise<
        SessionListPage
      >;
    const single = await list();
    assertEquals(single.items.map((r) => r.title), ["a", "z"]);
    assertEquals(single.older, "host:2");
    assertEquals(single.load.generation, "host");
    assertEquals((await list(single.older!)).items.map((r) => r.title), [
      "x",
      "b",
    ]);
    assertEquals(single.items[0].hierarchy?.rootID, id("a"));

    const second = instances.add(
      { id: "other", kind: "fixture" },
      other.harness,
    );
    await startInstance(second, app.index, app.ownership, app.connections);
    // Neither native catalog is required to have published its inventory yet.
    const result = [];
    let before: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await list(before);
      const repeated = await list(before);
      assertEquals(page.items, repeated.items);
      assertEquals(page.older, repeated.older);
      result.push(page.items.map((r) => r.title));
      before = page.older ?? undefined;
    }
    assertEquals(result, [["a", "z"], ["y", "x"], ["b", "c"], ["d", "e"], [
      "last",
    ]]);
    assertEquals(before, undefined);
    assertEquals(app.ownership.get(id("y")), "other");
  } finally {
    await app.stop();
  }
});

test("socket subscription counts bind at admission and release only the actual owner", async () => {
  const config = await settings(), pending = row("pending", 1);
  const host = backend("host", []), other = backend("other", [pending]);
  const instances = new InstanceRegistry(
    { id: "host", kind: "fixture" },
    host.harness,
  );
  const second = instances.add({ id: "other", kind: "fixture" }, other.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    const a = await socket(app.server.addr.port),
      b = await socket(app.server.addr.port);
    a.send({ t: "subscribe", sessionID: pending.id });
    a.send({ t: "subscribe", sessionID: pending.id });
    b.send({ t: "subscribe", sessionID: pending.id });
    b.send({ t: "subscribe", sessionID: id("abandoned") });
    b.send({ t: "unsubscribe", sessionID: id("abandoned") });
    await Promise.all([a.rpc("prefs.get", {}), b.rpc("prefs.get", {})]);
    assertEquals(host.calls, []);
    assertEquals(other.calls, []);
    other.sink.indexUpsert(pending);
    other.sink.indexUpsert(row("abandoned", 1));
    await Promise.resolve();
    assertEquals(other.calls, [["subscriptions", pending.id, 2]]);
    a.send({ t: "unsubscribe", sessionID: pending.id });
    await a.rpc("prefs.get", {});
    await app.stop();
    assertEquals(
      other.calls,
      [2, 1, 0].map((count) => ["subscriptions", pending.id, count]),
    );
    assertEquals(host.calls, []);
  } finally {
    await app.stop();
  }
});

test("sole host serves a read during restart indexing and publishes diagnosed failures", async () => {
  const config = await settings(), legacy = row("legacy", 1);
  const initial = backend("host", [legacy]);
  const first = await startApplication(
    config,
    new InstanceRegistry({ id: "host", kind: "fixture" }, initial.harness),
    config.state.path,
  );
  assertEquals(first.ownership.get(legacy.id), undefined);
  await first.stop();

  const host = backend("host", [legacy]);
  const started = Promise.withResolvers<void>(),
    known = Promise.withResolvers<void>();
  const get = host.harness.core.getSession.bind(host.harness.core);
  host.harness.core.getSession = async (id, signal, purpose) => {
    if (id === legacy.id) {
      started.resolve();
      await known.promise;
    }
    return await get(id, signal, purpose);
  };
  const logs: string[] = [];
  const app = await startApplication(
    config,
    new InstanceRegistry({ id: "host", kind: "fixture" }, host.harness),
    config.state.path,
    {
      diagnostic: (_level, message) => logs.push(message),
    },
  );
  try {
    const ws = await socket(app.server.addr.port);
    const reading = ws.rpc<RpcResult<"session.get">>("session.get", {
      sessionID: legacy.id,
    });
    // Both paths must settle; a premature routing rejection must fail this test, not hang it.
    await Promise.race([started.promise, reading]);
    // Plan decision 3: the Session Directory's identity probe is the native
    // proof that admits the unowned session before its body read.
    assertEquals(app.ownership.get(legacy.id), "host");
    assertEquals(app.index.getMetadata(legacy.id), undefined);
    known.resolve();
    assertEquals((await reading).id, legacy.id);
    assertEquals(app.ownership.get(legacy.id), "host");
    assertEquals(
      (await ws.rpc<RpcResult<"session.get">>("session.get", {
        sessionID: legacy.id,
      })).id,
      legacy.id,
    );
    const error = await assertRejects(
      () => ws.rpc("session.get", { sessionID: id("absent") }),
      RequestFailure,
    );
    // The probe found no such session: the Directory refuses the read
    // without asking native for it, and the refusal is diagnosed.
    assertEquals(error.failure.code, "session.missing");
    assert(
      logs.some((line) =>
        line.includes(
          `operation session.get ${error.failure.diagnosticID}: That session is no longer available.`,
        )
      ),
    );
    assertEquals(app.ownership.get(id("absent")), undefined);
  } finally {
    known.resolve();
    await app.stop();
  }
});

test("aggregate pagination keeps native cursor order when mergeListed advances timeUpdated", async () => {
  const config = await settings();
  const a = backend("a", [row("a1", 10), row("a2", 9)]);
  const b = backend("b", [row("b1", 8)]);
  let mergedA2 = false;
  bindReportedReads(a.harness.core, () =>
    ({
      mergeListed(items: readonly IndexMetadata[]) {
        return items.map((item: IndexMetadata) => {
          if (item.id === id("a2")) {
            mergedA2 = true;
            return { ...item, timeUpdated: 20 };
          }
          return item;
        });
      },
    }) as unknown as ReportBridge);
  const instances = new InstanceRegistry(
    { id: "a", kind: "fixture" },
    a.harness,
  );
  const second = instances.add({ id: "b", kind: "fixture" }, b.harness);
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    const ws = await socket(app.server.addr.port);
    const p1 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
    });
    assertEquals(p1.items.map((item) => item.id), [id("a1")]);
    assert(p1.older);
    const p2 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
      before: p1.older,
    });
    assert(mergedA2);
    assertEquals(p2.items.map((item) => item.id), [id("a2")]);
    assert(p2.older);
    const p3 = await ws.rpc<SessionListPage>("sessions.list", {
      directory,
      limit: 1,
      before: p2.older,
    });
    assertEquals(p3.items.map((item) => item.id), [id("b1")]);
  } finally {
    await app.stop();
  }
});
