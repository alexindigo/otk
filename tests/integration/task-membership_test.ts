// SPDX-License-Identifier: LGPL-3.0-only
import { resources, test } from "../support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { createTaskActions, RequestFailure } from "@otk/client";
import type {
  RequestRef,
  RpcResult,
  ServerFrame,
  TaskRecord,
} from "@otk/protocol";
import { fixture } from "../support/config.ts";
import { inboxBrowserFixture } from "../support/inbox-browser.ts";
import { WsClient } from "../support/ws-client.ts";
import { nativeBehavior, nativeDiscovery } from "../support/native-testing.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { serve } from "../support/http.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";

test("create-in-task exact pending root survives held native HTTP and restart", async () => {
  const { oc } = await nativeBehavior();
  const first = await oc.createSession("Original member");
  const nativeCreated = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  let creates = 0;
  const v2 = oc.kind === "opencode-v2-server";
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const isCreate = request.method === "POST" &&
        url.pathname === (v2 ? "/api/session" : "/session");
      const payload = isCreate ? await request.clone().json() : undefined;
      const response = await fetch(
        new Request(oc.url + url.pathname + url.search, request),
      );
      if (
        request.method !== "POST" ||
        url.pathname !== (v2 ? "/api/session" : "/session")
      ) return response;
      creates++;
      const bytes = await response.arrayBuffer();
      assert(response.ok, new TextDecoder().decode(bytes));
      const result = JSON.parse(new TextDecoder().decode(bytes));
      const id = v2 ? result.data.id : result.id;
      if (v2) assertEquals(payload.id, id);
      assertEquals(
        typeof (v2 ? result.data : result).metadata?.["otk.task-create"],
        v2 ? "undefined" : "string",
      );
      nativeCreated.resolve(`${v2 ? "opcv2" : "opcv1"}-${id}`);
      await release.promise;
      return new Response(bytes, {
        status: response.status,
        headers: response.headers,
      });
    },
  );
  resources().defer("native create response proxy", () => proxy.shutdown());
  const url = `http://127.0.0.1:${proxy.addr.port}`;
  const app = await SidecarTest.start({
    root: oc.root,
    directory: oc.directory,
    db: oc.db,
    url,
    kind: oc.kind,
    discoveryEnv: await nativeDiscovery(oc, url),
  });
  const open = async () => {
    const c = new WsClient(app.url);
    c.lease({ directory: oc.directory, crumbs: [], rows: [] });
    await c.connect();
    return c;
  };
  let c = await open();
  const roots = (frame: ServerFrame): string[] => {
    const entities = frame.t === "inbox.snapshot"
      ? Object.values(frame.inbox.entities ?? {})
      : frame.t === "inbox.patch"
      ? frame.ops.flatMap((op) => op.op === "entity.upsert" ? [op.value] : [])
      : [];
    return entities.flatMap((entity) =>
      entity.discovered?.roster?.map(({ id }) => id) ?? []
    );
  };
  try {
    const task = await c.rpc<TaskRecord>("tasks.create", {
      directory: oc.directory,
      name: "Editor",
      sessions: [first.id],
    });
    const welcome = c.frames.find((frame) => frame.t === "welcome");
    assert(welcome?.t === "welcome");
    const ref: RequestRef = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      window: welcome.requests.window.id,
    };
    const params = { taskID: task.id };
    c.send({ t: "request", ref, method: "tasks.createSession", params });
    const placedID = await nativeCreated.promise;
    const outside = await oc.createSession("Outside while held");
    await c.wait((frame) => roots(frame).includes(outside.id));
    const pending = await c.rpc<RpcResult<"tasks.destination">>(
      "tasks.destination",
      { sessionID: placedID },
    );
    assertEquals(pending?.hierarchy.membership?.kind, "pending");
    assert(!c.frames.some((frame) => roots(frame).includes(placedID)));
    await c.close();
    await app.restart();
    c = await open();
    c.send({
      t: "request",
      ref: { ...ref, id: crypto.randomUUID() },
      method: "tasks.createSession",
      params,
    });
    const result = await c.wait((frame) =>
      frame.t === "request.result" && frame.ref.key === ref.key
    );
    assert(
      result.t === "request.result" && result.outcome.ok,
      JSON.stringify(result),
    );
    const placed = result.outcome.result as RpcResult<"tasks.createSession">;
    assertEquals(placed.task.sessions, [first.id, placedID]);
    assertEquals(creates, 1);
    assert(!c.frames.some((frame) => roots(frame).includes(placedID)));

    // Reconstruct the durable boundary immediately before dispatch. Reuse an
    // actual admission fingerprint for the same method, principal and input.
    // No native call was made for this new intent key before process startup.
    const beforeDispatch = { ...ref, key: crypto.randomUUID() };
    release.resolve();
    await c.close();
    await app.restart(() => {
      using db = new DatabaseSync(join(app.statePath, "otk.db"));
      const columns = db.prepare("PRAGMA table_info(request_receipts)").all()
        .map(({ name }) => String(name));
      const changes: Record<string, string> = {
        intent_key: "?",
        state: "'queued'",
        dispatched_at: "NULL",
        owner_run: "NULL",
        seq: "1",
        receipt_kind: "'task-create-pending'",
        receipt_json: "?",
      };
      db.prepare(
        `INSERT INTO request_receipts (${columns.join(",")}) SELECT ${
          columns.map((column) => changes[column] ?? column).join(",")
        } FROM request_receipts WHERE intent_key=?`,
      ).run(
        beforeDispatch.key,
        JSON.stringify({
          directory: oc.directory,
          kind: v2 ? "identity" : "marker",
          key: v2 ? placedID : crypto.randomUUID(),
        }),
        ref.key,
      );
      return Promise.resolve();
    });
    c = await open();
    assertEquals(
      creates,
      1,
      "startup cannot dispatch without reattached input",
    );
    c.send({
      t: "request",
      ref: { ...beforeDispatch, id: crypto.randomUUID() },
      method: "tasks.createSession",
      params,
    });
    const replay = await c.wait((frame) =>
      frame.t === "request.result" && frame.ref.key === beforeDispatch.key
    );
    assert(
      replay.t === "request.result" && replay.outcome.ok,
      JSON.stringify(replay),
    );
    const twice = replay.outcome.result as RpcResult<"tasks.createSession">;
    assertEquals(twice.task.sessions, [first.id, placedID, twice.session.id]);
    assertEquals(creates, 2);
    assert(!c.frames.some((frame) => roots(frame).includes(twice.session.id)));
  } finally {
    release.resolve();
    await c.close();
    await app.stop();
  }
});

test("create-in-task places and returns both roots in one operation", async () => {
  const f = await inboxBrowserFixture(await fixture());
  const c = new WsClient(f.url), first = f.entries[0];
  c.lease({ directory: first.directory, crumbs: [], rows: [] });
  try {
    await c.connect();
    const task = await c.rpc<TaskRecord>("tasks.create", {
      directory: first.directory,
      name: "Editor",
      sessions: [first.id],
    });
    const result = await c.rpc<{ task: TaskRecord; session: { id: string } }>(
      "tasks.createSession",
      { taskID: task.id },
    );
    assertEquals(result.task.sessions, [first.id, result.session.id]);
    assertEquals(result.task.id, task.id);
    const placed = await c.rpc<TaskRecord[]>("tasks.list", {
      directory: first.directory,
    });
    assertEquals(placed.find(({ id }) => id === task.id), result.task);
  } finally {
    await c.close();
    await f.app.stop();
  }
});

for (const change of ["add", "remove"]) {
  test(`captured task actions preserve concurrent ${change} from another connection`, async () => {
    const root = await fixture(), f = await inboxBrowserFixture(root);
    const a = new WsClient(f.url), b = new WsClient(f.url);
    for (const client of [a, b]) {
      client.lease({ directory: f.entries[0].directory, crumbs: [], rows: [] });
    }
    try {
      await a.connect();
      await b.connect();
      const base = f.entries[0];
      for (const id of ["tstv1-second", "tstv1-third"]) {
        f.add({ ...base, id, title: id });
      }
      const task = await a.rpc<TaskRecord>("tasks.create", {
        directory: base.directory,
        name: "Shared task",
        sessions: [base.id],
      });
      const actions = (client: WsClient) =>
        createTaskActions({
          call: (method, params) => client.rpc(method, params),
        }, base.directory);
      if (change === "add") {
        await Promise.all([
          actions(a).add(task, "tstv1-second"),
          actions(b).add(task, "tstv1-third"),
        ]);
      } else {
        await b.rpc("tasks.sessions", { id: task.id, sessions: [] });
        await actions(a).add(task, "tstv1-second");
      }
      const expected = change === "add"
        ? [base.id, "tstv1-second", "tstv1-third"]
        : ["tstv1-second"];
      const saved = (await a.rpc<TaskRecord[]>("tasks.list", {}))[0];
      assertEquals(
        saved.sessions.slice().sort(),
        expected.slice().sort(),
        "Captured task membership overwrote another connection's intent",
      );
      for (const client of [a, b]) {
        const frame = await client.wait((frame) =>
          frame.t === "inbox.patch" &&
          frame.ops.some((op) =>
            op.op === "task.upsert" && op.task.id === task.id &&
            op.task.sessions.length === expected.length &&
            expected.every((id) => op.task.sessions.includes(id))
          )
        );
        assertEquals(frame.t, "inbox.patch");
      }
    } finally {
      await a.close();
      await b.close();
      await f.app.stop();
    }
  });
}

test("task member operations are idempotent, ordered, exclusive, validated and durable", async () => {
  const root = await fixture();
  let f = await inboxBrowserFixture(root), c = new WsClient(f.url);
  c.lease({ directory: f.entries[0].directory, crumbs: [], rows: [] });
  try {
    await c.connect();
    const base = f.entries[0];
    for (const id of ["tstv1-second", "tstv1-third", "tstv1-fourth"]) {
      f.add({ ...base, id, title: id });
    }
    const task = await c.rpc<TaskRecord>("tasks.create", {
      directory: base.directory,
      name: "Shared task",
      sessions: [base.id],
    });
    const other = await c.rpc<TaskRecord>("tasks.create", {
      directory: base.directory,
      name: "Other task",
      sessions: ["tstv1-third"],
    });
    const add = (sessionID: string, id = task.id) =>
      c.rpc<TaskRecord>("tasks.addSession", { id, sessionID });
    const remove = (sessionID: string, id = task.id) =>
      c.rpc<TaskRecord>("tasks.removeSession", { id, sessionID });
    await Promise.all([add("tstv1-second"), add("tstv1-second")]);
    assertEquals((await add(base.id)).sessions, [base.id, "tstv1-second"]);
    await assertRejects(() => add("tstv1-third"));
    const foreign = await assertRejects(
      () => add("tstv1-atmosphera"),
      RequestFailure,
    );
    assertEquals(foreign.failure.code, "request.params");
    await assertRejects(() =>
      c.rpc("tasks.create", {
        directory: base.directory,
        name: "Foreign root",
        sessions: ["tstv1-atmosphera"],
      }), RequestFailure);
    await assertRejects(() =>
      c.rpc("tasks.sessions", {
        id: task.id,
        sessions: [base.id, "tstv1-atmosphera"],
      }), RequestFailure);
    assertEquals((await remove("tstv1-third")).sessions, [
      base.id,
      "tstv1-second",
    ]);
    assertEquals((await remove("tstv1-third", other.id)).sessions, []);
    assertEquals((await add("tstv1-third")).sessions, [
      base.id,
      "tstv1-second",
      "tstv1-third",
    ]);
    await Promise.all([remove(base.id), remove(base.id), add("tstv1-fourth")]);
    assertEquals((await add(base.id)).sessions, [
      "tstv1-second",
      "tstv1-third",
      "tstv1-fourth",
      base.id,
    ]);
    // Delayed removals cannot ungroup a member that has since moved elsewhere.
    await remove("tstv1-third");
    await add("tstv1-third", other.id);
    await remove("tstv1-third");
    for (const method of ["tasks.addSession", "tasks.removeSession"]) {
      for (const sessionID of [undefined, "", [], 3]) {
        await assertRejects(() => c.rpc(method, { id: task.id, sessionID }));
      }
      await assertRejects(() =>
        c.rpc(method, { id: "unknown", sessionID: base.id })
      );
    }
    const saved = await c.rpc<TaskRecord[]>("tasks.list", {});
    assertEquals(saved.find((t) => t.id === task.id)!.sessions, [
      "tstv1-second",
      "tstv1-fourth",
      base.id,
    ]);
    assertEquals(saved.find((t) => t.id === other.id)!.sessions, [
      "tstv1-third",
    ]);
    await c.close();
    await f.app.stop();
    f = await inboxBrowserFixture(root);
    c = new WsClient(f.url);
    c.lease({ directory: f.entries[0].directory, crumbs: [], rows: [] });
    await c.connect();
    assertEquals(await c.rpc("tasks.list", {}), saved);
  } finally {
    await c.close();
    await f.app.stop();
  }
});

for (const reopen of [false, true]) {
  test(
    reopen
      ? "task membership validation cannot publish across a close and reopen"
      : "task membership validation cannot publish into a task closed while awaiting the backend",
    async () => {
      const root = await fixture(), f = await inboxBrowserFixture(root);
      const a = new WsClient(f.url), b = new WsClient(f.url);
      for (const client of [a, b]) {
        client.lease({
          directory: f.entries[0].directory,
          crumbs: [],
          rows: [],
        });
      }
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const get = f.app.backend.core.identities;
      f.app.backend.core.identities = async (ids) => {
        if (ids.includes("tstv1-late")) {
          entered.resolve();
          await release.promise;
          return [{ ...(await get(["tstv1-otk"]))[0], id: "tstv1-late" }];
        }
        return await get(ids);
      };
      try {
        await a.connect();
        await b.connect();
        const task = await a.rpc<TaskRecord>("tasks.create", {
          directory: f.entries[0].directory,
          name: "Closing task",
          sessions: [f.entries[0].id],
        });
        const pending = assertRejects(() =>
          a.rpc("tasks.addSession", { id: task.id, sessionID: "tstv1-late" })
        );
        await entered.promise;
        await b.rpc("tasks.close", { id: task.id });
        const retained = { ...task, closed: true as const, closeRevision: 1 };
        assertEquals(await a.rpc<TaskRecord[]>("tasks.list", {}), [retained]);
        const expected = reopen
          ? await b.rpc<TaskRecord>("tasks.open", {
            id: task.id,
            sessionID: task.sessions[0],
            closeRevision: 1,
          })
          : retained;
        if (reopen) {
          assertEquals(expected, {
            ...task,
            closeRevision: 1,
            reopenSession: task.sessions[0],
          });
        }
        release.resolve();
        await pending;
        const next = await b.rpc<TaskRecord>("tasks.create", {
          directory: f.entries[0].directory,
          name: "Next task",
          sessions: ["tstv1-late"],
        });
        assertEquals(
          await a.rpc<TaskRecord[]>("tasks.list", {}),
          [expected, next],
          "2.139 retains the closed task and its original members, not the late add",
        );
      } finally {
        release.resolve();
        await a.close();
        await b.close();
        await f.app.stop();
      }
    },
  );
}
