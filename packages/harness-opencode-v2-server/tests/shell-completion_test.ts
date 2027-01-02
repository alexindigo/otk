// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { NativeMetadata } from "../native-metadata.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { registration } from "../registration.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import type { V2Event } from "../stream.ts";
import type { Process } from "@otk/contract";

test("V2 shell work retires without yellow; durable shell/execution finishes remain live across stale inventory", async () => {
  const root = await tempDir("v2-shell-completion-");
  const id = "opcv2-ses_owner";
  const supervision = new SessionSupervision();
  const rows: NativeMetadata[] = [];
  let idle = 100;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  function push(event: V2Event): void {
    assert(controller);
    controller.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function serve(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.5.1", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) return Response.json({ location: { directory: "/repo" }, data: [] });
      if (path === "/api/session/ses_owner") {
        return Response.json({
          data: {
            id: "ses_owner",
            projectID: "p",
            location: { directory: "/repo" },
            title: `Idle ${idle}`,
            outcome: "succeeded",
            time: { created: 1, updated: idle, busy: 10, idle },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({
          data: [{
            id: "msg_idle",
            type: "idle",
            outcome: "succeeded",
            time: { created: idle },
          }],
          cursor: {},
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(stream) {
              controller = stream;
              push({ type: "server.connected", data: {} });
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
      version: "2.5.1",
      pid: 42,
    }),
  );
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 60_000,
    },
    {},
    testPublication(settings.messages),
  );
  async function latest(predicate: (row: NativeMetadata) => boolean) {
    return await waitFor(() => rows.at(-1), (row) => !!row && predicate(row));
  }
  try {
    await host.core.start({
      retainedSessions: [id],
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {},
      indexUpsert(row) {
        if (row.id === id) rows.push(row);
      },
    });
    await latest((row) => row.activity?.terminal === 100);
    assertEquals(supervision.session(rows.at(-1)!, 100).state, "none");
    for (const type of ["shell.exited", "shell.deleted"]) {
      const shell = {
        id: `sh_${type}`,
        command: "automation",
        status: "running",
        metadata: { sessionID: "ses_owner" },
        time: { started: 200 },
      };
      push({
        type: "shell.created",
        created: 200,
        location: { directory: "/repo" },
        data: { info: shell },
      });
      const working = await latest((row) =>
        row.activity?.work?.keys.includes(shell.id) === true
      );
      assertEquals(supervision.session(working!, 100).state, "working");
      push({ type, created: 1798585276831, data: { id: shell.id } });
      const ended = await latest((row) =>
        row.activity?.work?.terminalShells?.includes(shell.id) === true
      );
      assertEquals(ended?.activity?.terminal, 100);
      assertEquals(supervision.session(ended!, 100).state, "none");
    }
    push({
      type: "session.shell.ended",
      created: 400,
      data: {
        sessionID: "ses_owner",
        shell: { id: "sh_user", status: "exited" },
      },
    });
    const shell = await latest((row) => row.activity?.terminal === 400);
    assertEquals(shell?.activity?.terminalOrigin, "live");
    assertEquals(supervision.session(shell!, 100).state, "finishedUnseen");

    // The API/SQL inventory is still behind the durable live user-shell edge.
    idle = 101;
    push({
      type: "session.metadata.updated",
      data: { sessionID: "ses_owner" },
    });
    const stale = await latest((row) => row.title === "Idle 101");
    assertEquals(stale?.activity?.terminal, 400);
    assertEquals(stale?.activity?.terminalObservedLive, true);
    assertEquals(supervision.session(stale!, 100).state, "finishedUnseen");

    idle = 500;
    push({
      type: "session.execution.succeeded",
      created: 500,
      data: { sessionID: "ses_owner" },
    });
    const execution = await latest((row) => row.activity?.terminal === 500);
    assertEquals(execution?.activity?.terminalOrigin, "live");
    assertEquals(supervision.session(execution!, 400).state, "finishedUnseen");
    push({
      type: "session.message.updated",
      data: {
        sessionID: "ses_owner",
        message: { type: "shell", time: { completed: 600 } },
      },
    });
    const durable = await latest((row) => row.activity?.terminal === 600);
    assertEquals(durable?.activity?.terminalOrigin, "live");
    assertEquals(supervision.session(durable!, 500).state, "finishedUnseen");
    assertEquals(supervision.session(durable!, 600).state, "none");
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 joins the immediate environment probe and publishes dead retirement and restart-safe stall facts without waiting for the periodic review", async () => {
  const root = await tempDir("v2-shell-liveness-connect-");
  const rows: NativeMetadata[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const now = Date.now();
  const shells = ["dead", "stalled"].map((id) => ({
    id: `sh_${id}`,
    command: `python3 ${id}.py`,
    pid: id === "dead" ? 123 : 456,
    file: `/output/${id}.out`,
    status: "running",
    metadata: { sessionID: "ses_owner" },
    time: { started: now - 1_000_000 },
  }));
  const removed: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function serve(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.5.1", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/shell") return Response.json({ data: shells });
      if (path.startsWith("/api/shell/") && request.method === "DELETE") {
        removed.push(path);
        return new Response(null, { status: 204 });
      }
      if (path === "/api/permission/request" || path === "/api/form") {
        return Response.json({ location: { directory: "/repo" }, data: [] });
      }
      if (path === "/api/session/ses_owner") {
        return Response.json({
          data: {
            id: "ses_owner",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Shell owner",
            outcome: "succeeded",
            time: { created: 1, updated: 100, busy: 10, idle: 100 },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({
          data: [{
            id: "msg_idle",
            type: "idle",
            outcome: "succeeded",
            time: { created: 100 },
          }],
          cursor: {},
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
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const process = {
    run() {
      entered.resolve();
      return release.promise.then(() => ({ handle: "probe" }));
    },
    output() {
      return Promise.resolve({
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({
              sh_dead: { process: { exists: false } },
              sh_stalled: {
                process: { exists: true },
                file: { exists: true, size: 1, mtimeMs: now - 900_000 },
              },
            })));
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
      });
    },
    wait() {
      return Promise.resolve({ code: 0 });
    },
  } as unknown as Process;
  const serviceFile = root + "/service.json", settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.5.1",
      pid: 42,
    }),
  );
  const host = hostedFixture(registration, {
    serviceFile,
    harness: settings.harness,
    messages: settings.messages,
    activityReviewMs: 60_000,
  }, {
    environment: { id: "managed", epoch: 1, facets: { process } },
  }, testPublication(settings.messages));
  try {
    await host.core.start({
      retainedSessions: ["opcv2-ses_owner"],
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      invalidate() {},
      bootstrapComplete() {},
      indexUpsert(row) {
        rows.push(row);
      },
    });
    await entered.promise;
    assertEquals(rows.at(-1)?.activity?.work?.keys.includes("sh_dead"), true);
    release.resolve();
    const final = await waitFor(
      () => rows.at(-1),
      (row) =>
        row?.activity?.work?.terminalShells?.includes("sh_dead") === true &&
        row.activity.work.items?.some((item) =>
            item.stalledSince !== undefined
          ) === true,
    );
    assertEquals(removed, ["/api/shell/sh_dead"]);
    assertEquals(
      final?.activity?.work?.items?.filter((item) => item.kind === "shell"),
      [{
        id: "sh_stalled",
        kind: "shell",
        label: "Shell",
        title: "python3 stalled.py",
        command: "python3 stalled.py",
        startedAt: now - 1_000_000,
        stalledSince: now - 900_000,
      }],
    );
  } finally {
    release.resolve();
    await host.core.stop();
    await server.shutdown();
  }
});
