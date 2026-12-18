// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../support/transcript-publication.ts";
import { hostedFixture } from "../support/hosted-registration.ts";
import { assertEquals } from "@std/assert";
import { SessionIndex } from "@otk/harness";
import { DatabaseSync } from "node:sqlite";
import { registration } from "@otk/harness-opencode-v2-server";
import type { DeliveredEvidence } from "@otk/protocol";
import { SessionSupervision } from "../../core/index/supervision.ts";
import { cfg } from "../support/config.ts";
import { tempDir, test } from "../support/resources.ts";
import { waitFor } from "../support/opencode.ts";
import { v2TerminalReader } from "../support/v2-terminal-reader.ts";

test("V2 inventory resyncs keep durable delivery; only the store can change it", async () => {
  const root = await tempDir("delivery-retention-");
  const serviceFile = root + "/service.json", settings = cfg();
  const nativeSettings = {
    serviceFile,
    harness: settings.harness,
    messages: settings.messages,
  };
  const { mint } = registration(nativeSettings).sessionCodes;
  function qualify(nativeID: string): string {
    return `${mint}-${nativeID}`;
  }
  const index = new SessionIndex(), child = qualify("ses_child");
  const parent = qualify("ses_parent");
  const { db, digest, derivedFile, path } = v2TerminalReader(
    root,
    serviceFile,
    index,
  );
  // Match OpenCode's native journal mode while the reader and fixture writer
  // access the same database independently.
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE event(id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER,
      type TEXT, created INTEGER, data TEXT);
    INSERT INTO project VALUES ('p','/fixture');
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/fixture',NULL,1,300,NULL,NULL,'Parent'),
      ('ses_child','p','/fixture','ses_parent',1,200,200,'succeeded','Helper'),
      ('ses_control_parent','p','/fixture',NULL,1,120,NULL,NULL,'Control parent'),
      ('ses_control_child','p','/fixture','ses_control_parent',1,100,100,'succeeded','Control helper');
    INSERT INTO session_message VALUES
      ('msg_idle','ses_child','idle',1,200,200,'{"outcome":"succeeded"}'),
      ('msg_control_idle','ses_control_child','idle',1,100,100,'{"outcome":"succeeded"}'),
      ('msg_control_receipt','ses_control_parent','synthetic',1,120,120,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_control_child"}}');
  `);
  const natives = new Map([
    ["ses_parent", {
      id: "ses_parent",
      projectID: "p",
      location: { directory: "/fixture" },
      title: "Parent",
      time: { created: 1, updated: 300 },
    }],
    ["ses_child", {
      id: "ses_child",
      parentID: "ses_parent",
      projectID: "p",
      location: { directory: "/fixture" },
      title: "Helper",
      time: { created: 1, updated: 200, idle: 200 },
      outcome: "succeeded",
      runID: "msg_idle",
    }],
  ]);
  const fact: DeliveredEvidence = {
    parentID: parent,
    receipt: "msg_report",
    terminal: 200,
    runID: "msg_idle",
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/project") {
        return Response.json([{ id: "p", canonical: "/fixture" }]);
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/fixture" }]);
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({ location: { directory: "/fixture" }, data: [] });
      }
      const session = /^\/api\/session\/([^/]+)$/.exec(path);
      if (session && natives.has(session[1])) {
        return Response.json({ data: natives.get(session[1]) });
      }
      if (/^\/api\/session\/[^/]+\/message$/.test(path)) {
        return Response.json({ data: [], cursor: {} });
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
    { ...nativeSettings, nativeDbPath: path },
    {
      digest,
      ownDigest: true,
      nativeDbPath: path,
      adapterStorage: () => digest.adapterStorage,
    },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
  );
  const supervision = new SessionSupervision();
  const unseen = () => supervision.session(index.getMetadata(child)!, 0).unseen;
  const signal = new AbortController().signal;
  const { stream } = adapter.native;
  function receive(receipt: string, generation = 1) {
    return stream.ports.event(
      {
        type: "session.inbox.delivered",
        created: 399,
        data: { sessionID: "ses_parent", inboxID: receipt },
      },
      stream.client,
      signal,
      generation,
    );
  }
  function result(receipt: string, childID: string, seq: number, at: number) {
    db.prepare(
      "INSERT INTO session_message VALUES (?, 'ses_parent', 'synthetic', ?, ?, ?, ?)",
    )
      .run(
        receipt,
        seq,
        at,
        at,
        JSON.stringify({
          metadata: { source: "subagent", state: "completed", childID },
        }),
      );
  }
  function laterChild(id: string, at: number) {
    db.prepare(
      "INSERT INTO session_v2 VALUES (?, 'p', '/fixture', 'ses_parent', 1, ?, ?, 'succeeded', ?)",
    )
      .run(id, at, at, id);
    db.prepare(
      "INSERT INTO session_message VALUES (?, ?, 'idle', 1, ?, ?, '{\"outcome\":\"succeeded\"}')",
    )
      .run(`msg_idle_${id}`, id, at, at);
  }
  try {
    await adapter.core.start({
      index,
      retainedSessions: [child],
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {},
      indexUpsert: (entry) => index.upsertMetadata(entry),
    });
    using derived = new DatabaseSync(
      derivedFile,
      { readOnly: true },
    );
    await waitFor(() =>
      derived.prepare(
        "SELECT complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get(parent)?.complete, (complete) => complete === 1);
    // The retained child's parent cursor can finish during the terminal scan.
    // Only the initial reader sweep can prove this SQL-only parent's receipt.
    await waitFor(
      () =>
        index.getMetadata(qualify("ses_control_child"))?.activity?.delivered,
      (proof) => proof?.receipt === "msg_control_receipt",
    );
    assertEquals(unseen(), true);
    // Both committed records exist, but only the exact current-generation
    // witness may wake the reader. Neither later child was in startup history.
    laterChild("ses_stale", 202);
    result("msg_stale", "ses_stale", 2, 240);
    await receive("msg_stale", 0);
    result("msg_report", "ses_child", 3, 300);
    await receive("msg_report");
    await waitFor(() => index.getMetadata(child)?.activity?.delivered, Boolean);
    assertEquals(index.getMetadata(child)?.activity?.delivered, fact);
    assertEquals(unseen(), false);
    assertEquals(index.getMetadata(qualify("ses_stale")), undefined);
    // Permission, form and project events resync inventories without
    // reconnecting; none of them may erase the store's delivered fact.
    for (
      const event of [
        {
          type: "permission.replied",
          created: 400,
          data: { sessionID: "ses_parent", requestID: "per_1", reply: "once" },
        },
        {
          type: "form.cancelled",
          created: 401,
          data: { sessionID: "ses_parent", id: "frm_1" },
        },
        { type: "project.updated", created: 402, data: {} },
      ]
    ) {
      await stream.ports.event(event, stream.client, signal, 1);
      assertEquals(index.getMetadata(child)?.activity?.delivered, fact);
      assertEquals(unseen(), false, event.type);
    }
    const current = index.getMetadata(child)!;
    index.upsertMetadata({
      ...current,
      title: "Newer live row",
      timeUpdated: 450,
    });
    // A later-discovered enqueue bounds this receipt before the child terminal.
    db.exec(`INSERT INTO event VALUES ('evt_old_enqueue','ses_parent',1,
      'session.inbox.enqueued.1',190,'{"inboxID":"msg_report"}');`);
    await receive("msg_report");
    await waitFor(
      () => index.getMetadata(child)?.activity?.delivered,
      (delivered) => delivered === undefined,
    );
    assertEquals(index.getMetadata(child)?.title, "Newer live row");
    assertEquals(index.getMetadata(child)?.activity?.terminal, 200);
    assertEquals(unseen(), true);
    assertEquals(
      supervision.session(index.getMetadata(child)!, 200).unseen,
      false,
    );

    // An older receipt cannot acknowledge a successor, even across resync.
    db.exec(
      `UPDATE session_v2 SET time_updated=500,time_idle=500 WHERE id='ses_child';
      INSERT INTO session_message VALUES
        ('msg_work_new','ses_child','assistant',2,499,499,'{}'),
        ('msg_idle_new','ses_child','idle',3,500,500,'{"outcome":"succeeded"}');`,
    );
    natives.get("ses_child")!.time = { created: 1, updated: 500, idle: 500 };
    natives.get("ses_child")!.runID = "msg_idle_new";
    await stream.ports.event(
      { type: "project.updated", created: 500, data: {} },
      stream.client,
      signal,
      1,
    );
    await waitFor(
      () => index.getMetadata(child)?.activity?.terminal,
      (at) => at === 500,
    );
    assertEquals(index.getMetadata(child)?.activity?.terminal, 500);
    assertEquals(unseen(), true, "an older report never covers a newer run");
    result("msg_later", "ses_child", 4, 501);
    await receive("msg_later");
    await waitFor(() => Promise.resolve(unseen()), (value) => !value);
    assertEquals(index.getMetadata(child)?.activity?.delivered, {
      ...fact,
      receipt: "msg_later",
      terminal: 500,
      runID: "msg_idle_new",
    });

    const deleted = qualify("ses_deleted");
    index.upsertMetadata({ ...current, id: deleted, activity: undefined });
    const tombstone = { at: 510, how: "provider" as const };
    index.applyDigest({
      id: deleted,
      revision: 1,
      summary: { state: "unavailable", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: tombstone,
    });
    laterChild("ses_deleted", 520);
    laterChild("ses_fresh", 530);
    result("msg_deleted", "ses_deleted", 5, 550);
    result("msg_fresh", "ses_fresh", 6, 560);
    await receive("msg_deleted");
    await receive("msg_fresh");
    await waitFor(
      () => index.getMetadata(qualify("ses_fresh"))?.activity?.delivered,
      Boolean,
    );
    assertEquals(
      index.get(qualify("ses_fresh"))?.activity?.delivered?.receipt,
      "msg_fresh",
    );
    assertEquals(index.get(deleted)?.deleted, tombstone);
    assertEquals(index.getMetadata(deleted)?.activity?.delivered, undefined);
  } finally {
    await adapter.core.stop();
    await server.shutdown();
    db.close();
  }
});
