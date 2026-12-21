// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../support/transcript-publication.ts";
import {
  hostedFixture,
  hostedRegistration,
} from "../support/hosted-registration.ts";
import { assertEquals } from "@std/assert";
import { SessionIndex } from "@otk/harness";
import { registration } from "@otk/harness-opencode-v2-server";
import type { SessionID } from "@otk/contract";
import {
  indexBackground as v1BackgroundIndex,
  registration as v1Registration,
} from "@otk/harness-opencode-v1";
import { DatabaseSync } from "node:sqlite";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { v1ReadCodecs } from "../../core/digest/v1-read-codecs.ts";
import { SessionSupervision } from "../../core/index/supervision.ts";
import { cfg } from "../support/config.ts";
import { bounded, tempDir, test } from "../support/resources.ts";
import { waitFor } from "../support/opencode.ts";
import { v2TerminalReader } from "../support/v2-terminal-reader.ts";
test("V2 stale work stops counting, metadata cannot revive clocks, and shutdown is not a finish", async () => {
  const root = await tempDir("supervision-adapter-");
  const index = new SessionIndex(), id = "opcv2-ses_fixture";
  let active = false, acknowledged = 50;
  const native = {
    id: "ses_fixture",
    projectID: "project",
    location: { directory: "/fixture" },
    title: "Interrupted in an earlier service lifetime",
    time: { created: 1, updated: 2, busy: 100, idle: 50 },
    outcome: "succeeded",
    slug: "fixture",
    version: "2.2.6",
    agent: "build",
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") {
        return Response.json({
          data: active ? { ses_fixture: { type: "running" } } : {},
        });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/ses_fixture/message") {
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/session/ses_fixture") {
        return request.method === "GET"
          ? Response.json({ data: native })
          : new Response(null, { status: 204 });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"type":"server.connected","data":{}}\n\n',
              ));
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* already closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = root + "/service.json", settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const adapter = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
    },
    {},
    testPublication(settings.messages),
  );
  const { stream } = adapter.native;
  const supervision = new SessionSupervision();
  const lamp = () =>
    supervision.session(index.getMetadata(id)!, acknowledged).state;
  try {
    await adapter.core.start({
      index,
      retainedSessions: [id],
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {},
      indexUpsert: (row) => index.upsertMetadata(row),
    });
    assertEquals(lamp(), "none");
    await adapter.native.capabilities["sessions.actions"]!.rename!(
      { id: id as SessionID, title: "Metadata only" },
      { signal: new AbortController().signal },
    );
    assertEquals(lamp(), "none");
    await stream.ports.event(
      {
        type: "session.renamed",
        data: { sessionID: native.id },
        created: 2,
      },
      stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(lamp(), "none", "historical clocks are not a work inventory");
    await stream.ports.event(
      {
        type: "session.shell.ended",
        data: {
          sessionID: native.id,
          shell: { id: "shell-before-subscription" },
        },
        created: 75,
      },
      stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(
      await waitFor(
        () => Promise.resolve(lamp()),
        (value) => value === "finishedUnseen",
      ),
      "finishedUnseen",
      "a scoped terminal is evidence even when its start was not observed",
    );
    assertEquals(index.getMetadata(id)?.activity?.work?.keys, []);
    acknowledged = 75;
    active = true;
    await stream.ports.event(
      {
        type: "session.execution.started",
        data: { sessionID: native.id },
        created: 100,
      },
      stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(
      await waitFor(
        () => Promise.resolve(lamp()),
        (value) => value === "working",
      ),
      "working",
    );
    native.time.idle = 200;
    native.outcome = "failed";
    await stream.ports.event(
      {
        type: "session.execution.failed",
        data: {
          sessionID: native.id,
          error: { message: "The usage limit has been reached" },
        },
        created: 200,
      },
      stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(
      await waitFor(
        () => Promise.resolve(lamp()),
        (value) => value === "needsYou",
      ),
      "needsYou",
      "2.72: an unseen failed terminal needs acknowledgement, never live work",
    );
    assertEquals(index.getMetadata(id)?.activity?.outcome, "failed");
    assertEquals(
      supervision.session(index.getMetadata(id)!, acknowledged).outcome,
      "failed",
    );
    acknowledged = 200;
    active = false;
    native.time.busy = 300;
    await stream.ports.event(
      {
        type: "session.execution.interrupted",
        data: { sessionID: native.id, reason: "shutdown" },
        created: 400,
      },
      stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(
      await waitFor(() => Promise.resolve(lamp()), (value) => value === "none"),
      "none",
      "shutdown loses continuity, not a terminal",
    );
    assertEquals(index.getMetadata(id)?.activity?.terminal, 200);
    stream.ports.disconnected(1);
    assertEquals(index.getMetadata(id)?.activity?.work?.fresh, false);
    assertEquals(lamp(), "none");
  } finally {
    await adapter.core.stop();
    await server.shutdown();
  }
});

test("V1 native status owns work; disconnect and candidate absence cannot refresh it or invent a finish", async () => {
  const root = await tempDir("supervision-v1-");
  const settings = cfg(), id = "opcv1-ses_fixture", index = new SessionIndex();
  settings.harness.db = root + "/native.db";
  const db = new DatabaseSync(settings.harness.db);
  db.exec(
    "CREATE TABLE session(id TEXT,parent_id TEXT,directory TEXT,project_id TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); INSERT INTO session VALUES('ses_fixture',NULL,'/fixture','p','Old terminal',1,2,NULL)",
  );
  db.prepare("INSERT INTO message VALUES('msg_old','ses_fixture',10,?)").run(
    JSON.stringify({
      role: "assistant",
      time: { created: 10, completed: 50 },
      finish: "stop",
    }),
  );
  const raw = {
    id: "ses_fixture",
    projectID: "p",
    directory: "/fixture",
    title: "Old terminal",
    time: { created: 1, updated: 2 },
  };
  let stream!: ReadableStreamDefaultController<Uint8Array>, boots = 0;
  const inventoryReads: string[] = [];
  let holdHealth = false;
  const release = Promise.withResolvers<void>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (["/session/status", "/permission", "/question"].includes(path)) {
        inventoryReads.push(path);
      }
      if (path === "/global/health") {
        if (holdHealth) await release.promise;
        return Response.json({ healthy: true, version: "1.19.3" });
      }
      if (path === "/experimental/session") return Response.json([raw]);
      if (path === "/session/status") return Response.json({});
      if (path === "/permission" || path === "/question") {
        return Response.json(
          [],
        );
      }
      if (path === "/global/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* already closed */ }
              }, { once: true });
            },
          }),
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  settings.harness.url = `http://127.0.0.1:${server.addr.port}`;
  const adapter = hostedRegistration(
    v1Registration(settings),
    settings.messages,
  );
  const owner = new SessionSupervision();
  const lamp = () => owner.session(index.getMetadata(id)!, 50).state;
  const emit = (type: string, properties: unknown) =>
    stream.enqueue(
      new TextEncoder().encode(
        `data: ${
          JSON.stringify({
            directory: "/fixture",
            payload: { type, properties },
          })
        }\n\n`,
      ),
    );
  try {
    await adapter.core.start({
      index,
      connection() {},
      indexReset: (rows) => index.resetMetadata(rows),
      indexUpsert: (row) => index.upsertMetadata(row),
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {
        boots++;
      },
    });
    await waitFor(() => boots, (n) => n === 1);
    assertEquals(lamp(), "none");
    assertEquals(
      owner.session(index.getMetadata(id)!, 0).state,
      "finishedUnseen",
    );
    assertEquals(
      inventoryReads,
      [],
      "Durable terminal history is not live directory demand",
    );
    emit("session.status", { sessionID: raw.id, status: { type: "busy" } });
    await waitFor(lamp, (state) => state === "working");
    emit("message.updated", {
      info: {
        id: "msg_intermediate",
        sessionID: raw.id,
        role: "assistant",
        agent: "build",
        time: { created: 100, completed: 200 },
        finish: "tool-calls",
      },
    });
    holdHealth = true;
    stream.close();
    await waitFor(
      () => index.getMetadata(id)?.activity?.work?.fresh,
      (fresh) => fresh === false,
    );
    assertEquals(lamp(), "none");
    release.resolve();
    await waitFor(() => boots, (n) => n === 2);
    assertEquals(lamp(), "none");
    emit("session.updated", {
      info: { ...raw, title: "Rename after reconnect" },
    });
    await waitFor(
      () => index.getMetadata(id)?.title,
      (title) => title === "Rename after reconnect",
    );
    assertEquals(lamp(), "none");
    assertEquals(index.getMetadata(id)?.activity?.terminal, 50);
  } finally {
    release.resolve();
    await adapter.core.stop();
    await server.shutdown();
    db.close();
  }
});

test("V1 terminal history publishes eligible ancestors before the child across scan pages", async () => {
  const root = await tempDir("terminal-order-v1-");
  const settings = cfg(), index = new SessionIndex();
  const dbPath = root + "/native.db";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE project (id TEXT, worktree TEXT, name TEXT, time_updated INTEGER);
    CREATE TABLE session (id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    INSERT INTO project VALUES ('p','/fixture',NULL,2);
    INSERT INTO session VALUES
      ('ses_z','p',NULL,'/fixture','Parent',1,2,NULL),
      ('ses_a','p','ses_z','/fixture','Child',1,2,NULL);
    INSERT INTO message VALUES
      ('m_z','ses_z',2,'{"role":"assistant","time":{"created":1,"completed":2}}'),
      ('m_a','ses_a',2,'{"role":"assistant","time":{"created":1,"completed":2}}');
  `);
  const parentID = "opcv1-ses_z", childID = "opcv1-ses_a";
  const published: string[] = [];
  const complete = Promise.withResolvers<void>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/global/health") {
        return Response.json({ healthy: true, version: "1.19.3" });
      }
      if (path === "/experimental/session") {
        return Response.json(
          url.searchParams.get("limit") === "1"
            ? [{
              id: "ses_z",
              projectID: "p",
              directory: "/fixture",
              title: "Parent",
              time: { created: 1, updated: 2 },
            }]
            : [],
        );
      }
      if (path === "/session/status") return Response.json({});
      if (path === "/permission" || path === "/question") {
        return Response.json([]);
      }
      if (path === "/global/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
              ));
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* Stream consumer already retired. */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  settings.harness.db = dbPath;
  settings.harness.url = `http://127.0.0.1:${server.addr.port}`;
  const digest = new DigestBridge({
    statePath: root + "/state",
    provider: "opencode-v1",
    managedReader: true,
    reads: v1ReadCodecs,
    background: v1BackgroundIndex({
      harness: settings.harness,
      index: settings.index,
      attachments: settings.attachments,
    }),
    native: {
      harness: settings.harness,
      index: settings.index,
      attachments: settings.attachments,
    },
    policy: { ...settings.digest, publishrows: 1 },
    publish() {},
    metadata(entries) {
      for (const row of entries) {
        if (!published.includes(row.id)) published.push(row.id);
        index.upsertMetadata(row);
      }
    },
  });
  const adapter = hostedRegistration(
    v1Registration(settings),
    settings.messages,
    testPublication(settings.messages),
    undefined,
    digest,
  );
  try {
    await digest.start();
    await adapter.core.start({
      index,
      connection() {},
      indexReset: (rows) => index.resetMetadata(rows),
      indexUpsert(row) {
        index.upsertMetadata(row);
        if (!published.includes(row.id)) published.push(row.id);
      },
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete: complete.resolve,
    });
    await bounded("historical catch-up", complete.promise);
    assertEquals(published, [parentID, childID]);
  } finally {
    await adapter.core.stop();
    await digest.stop();
    await server.shutdown();
    db.close();
  }
});

test("V2 a shell ending before its owner snapshot is still imported as terminal history", async () => {
  const root = await tempDir("supervision-snapshot-");
  const index = new SessionIndex();
  const complete = Promise.withResolvers<void>();
  let shellSnapshot = false;
  const id = "opcv2-ses_finished";
  const serviceFile = root + "/service.json", settings = cfg();
  const { db, digest, path } = v2TerminalReader(root, serviceFile, index);
  db.exec(`
    INSERT INTO project VALUES ('p','/fixture');
    INSERT INTO session_v2 VALUES
      ('ses_finished','p','/fixture',NULL,1,200,NULL,NULL,'Finished during bootstrap');
  `);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({
          version: "2.2.6",
          pid: 42,
        });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/project") {
        return Response.json([{ id: "p", canonical: "/fixture" }]);
      }
      if (path === "/api/debug/location") {
        return Response.json([{
          directory: "/fixture",
        }]);
      }
      if (path === "/api/shell") {
        // The shell existed before subscription, but finishes before this read.
        // There is no owned start identity and this complete inventory is empty.
        shellSnapshot = true;
        db.exec(`INSERT INTO session_message VALUES
          ('msg_shell','ses_finished','shell',1,1,200,'{"time":{"completed":200}}');`);
        return Response.json({ location: { directory: "/fixture" }, data: [] });
      }
      if (
        path === "/api/permission/request" || path === "/api/form"
      ) {
        return Response.json({
          location: { directory: "/fixture" },
          data: [],
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* already closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const adapter = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      nativeDbPath: path,
    },
    { digest, ownDigest: true, nativeDbPath: path },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
  );
  try {
    await adapter.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete: complete.resolve,
      indexUpsert: (entry) => index.upsertMetadata(entry),
    });
    await bounded("historical shell publication", complete.promise);
    assertEquals(shellSnapshot, true);
    await waitFor(() => index.getMetadata(id)?.activity?.terminal, Boolean);
    assertEquals(index.getMetadata(id)?.activity?.terminal, 200);
    assertEquals(
      new SessionSupervision().session(index.getMetadata(id)!, 0).state,
      "finishedUnseen",
    );
  } finally {
    await adapter.core.stop();
    await server.shutdown();
    db.close();
  }
});
