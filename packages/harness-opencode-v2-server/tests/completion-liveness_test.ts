// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { jobUpdatedSessionID } from "../adapter.ts";
import type { NativeMetadata } from "../native-metadata.ts";
import type { EventDispatchPressure } from "../native-policies.ts";
import type { V2Event } from "../stream.ts";
import { registration } from "../registration.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { resources, tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

Deno.test("jobUpdatedSessionID accepts only a session-owned job update", () => {
  assertEquals(
    jobUpdatedSessionID({
      type: "experimental.job.updated",
      data: { info: { sessionID: "ses_owner" } },
    }),
    "ses_owner",
  );
  for (
    const info of [
      undefined,
      null,
      [],
      "ses_owner",
      {},
      { sessionID: "" },
      { sessionID: "global" },
      { sessionID: 1 },
    ]
  ) {
    assertEquals(
      jobUpdatedSessionID({
        type: "experimental.job.updated",
        data: { info },
      }),
      undefined,
    );
  }
  assertEquals(
    jobUpdatedSessionID({ type: "experimental.job.updated" }),
    undefined,
  );
  assertEquals(
    jobUpdatedSessionID({
      type: "experimental.job.created",
      data: { info: { sessionID: "ses_owner" } },
    }),
    undefined,
  );
});

async function completionFixture() {
  const root = await tempDir("v2-completion-liveness-");
  const rows = new Map<string, NativeMetadata>();
  const errors: unknown[] = [];
  let idle = 100, busy = 10, running = false, waits = 0;
  let outcome = "succeeded", title = "initial";
  let jobs: object[] = [];
  let pressure: EventDispatchPressure | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let entered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  function push(event: V2Event) {
    assert(controller);
    controller.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async function respond(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.5.1", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/session/active") {
        return Response.json({ data: running ? { ses_owner: {} } : {} });
      }
      if (path === "/api/project") return Response.json([]);
      if (path === "/api/experimental/session/ses_owner/wait") {
        waits++;
        return new Response(null, { status: 204 });
      }
      if (path === "/api/experimental/session/ses_child/wait") {
        return new Response(null, { status: 204 });
      }
      if (path === "/api/experimental/job") {
        return Response.json({ data: jobs });
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form" || path.endsWith("/inbox")
      ) return Response.json({ data: [] });
      if (path === "/api/session/ses_owner") {
        if (held) {
          entered!.resolve();
          await held.promise;
        }
        return Response.json({
          data: {
            id: "ses_owner",
            projectID: "p",
            location: { directory: "/repo" },
            title,
            outcome,
            time: { created: 1, updated: idle, busy, idle },
          },
        });
      }
      if (path === "/api/session/ses_child") {
        return Response.json({
          data: {
            id: "ses_child",
            parentID: "ses_owner",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Child",
            outcome: "succeeded",
            time: { created: 1, updated: 200, idle: 200 },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({
          data: [{
            id: "msg_idle",
            type: "idle",
            outcome,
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
  resources().defer("completion endpoint", () => server.shutdown());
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
    undefined,
    (error) => errors.push(error),
    undefined,
    (value) => {
      pressure = value;
    },
  );
  resources().defer("completion host", () => host.core.stop());
  await host.core.start({
    retainedSessions: ["opcv2-ses_owner", "opcv2-ses_child"],
    connection() {},
    indexReset() {},
    indexRemove() {},
    content() {},
    invalidate() {},
    bootstrapComplete() {},
    indexUpsert(row) {
      rows.set(row.id, row);
    },
  });
  async function latest(predicate: (row: NativeMetadata) => boolean) {
    return await waitFor(
      () => rows.get("opcv2-ses_owner"),
      (row) => !!row && predicate(row),
    );
  }
  await latest((row) => row.activity?.terminal === 100);
  return {
    push,
    latest,
    waits: () => waits,
    errors,
    phase(fields: {
      idle?: number;
      busy?: number;
      running?: boolean;
      outcome?: string;
      jobs?: object[];
      title?: string;
    }) {
      idle = fields.idle ?? idle;
      busy = fields.busy ?? busy;
      running = fields.running ?? running;
      outcome = fields.outcome ?? outcome;
      jobs = fields.jobs ?? jobs;
      title = fields.title ?? title;
    },
    hold() {
      held = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      resources().defer("release metadata", () => held?.resolve());
      return entered.promise;
    },
    release() {
      held?.resolve();
      held = undefined;
    },
    async send(event: V2Event) {
      const handled = pressure?.handled ?? 0;
      push(event);
      await waitFor(() => pressure?.handled ?? 0, (n) => n > handled);
    },
  };
}

for (const outcome of ["succeeded", "failed", "interrupted"]) {
  test(`V2 coalesced ${outcome} -> started preserves live terminal without confirming its successor`, async () => {
    const f = await completionFixture();
    f.phase({ idle: 200, outcome });
    const entered = f.hold();
    f.push({
      type: `session.execution.${outcome}`,
      created: 200,
      data: {
        sessionID: "ses_owner",
        ...(outcome === "failed"
          ? { error: { type: "provider.content-filter", message: "Blocked" } }
          : {}),
      },
    });
    await entered;
    f.phase({ busy: 200, running: true, title: "successor" });
    await f.send({
      type: "session.execution.started",
      created: 200,
      data: { sessionID: "ses_owner" },
    });
    f.release();
    const row = await f.latest((row) => row.title === "successor");
    assertEquals(row?.activity?.terminal, 200);
    assertEquals(row?.activity?.terminalOrigin, "live");
    assertEquals(row?.activity?.outcome, outcome);
    assertEquals(row?.status, "busy");
    assertEquals(row?.activity?.completion?.confirmed, undefined);
    assertEquals(f.waits(), 0);
    if (outcome === "failed") {
      assertEquals(row?.activity?.terminalFailure?.facts?.reason, "Blocked");
    }
    // Once work disappears, the old terminal must still not acquire a candidate.
    f.phase({ running: false, title: "idle successor" });
    f.push({
      type: "session.metadata.updated",
      data: { sessionID: "ses_owner" },
    });
    await f.latest((row) => row.title === "idle successor");
    assertEquals(f.waits(), 0);
  });
}

for (const trigger of ["job", "compaction", "child"] as const) {
  test(`V2 ${trigger} completion dependency clearing retries only an existing live candidate`, async () => {
    const f = await completionFixture();
    function event(): V2Event {
      return trigger === "job"
        ? {
          type: "experimental.job.updated",
          data: {
            info: { sessionID: "ses_owner", id: "job" },
          },
        }
        : trigger === "compaction"
        ? { type: "session.compaction.ended", data: { sessionID: "ses_owner" } }
        : {
          type: "session.execution.succeeded",
          created: 200,
          data: { sessionID: "ses_child" },
        };
    }
    await f.send(event());
    assertEquals(f.waits(), 0);
    f.phase({
      idle: 200,
      jobs: [{
        id: "job",
        sessionID: "ses_owner",
        kind: "shell",
        shellID: "sh_result",
        status: "exited",
      }],
    });
    f.push({
      type: "session.execution.succeeded",
      created: 200,
      data: { sessionID: "ses_owner" },
    });
    await f.latest((row) =>
      row.activity?.completion?.pending?.includes("unconfirmed-result:job") ===
        true
    );
    const before = f.waits();
    f.phase({ jobs: [] });
    await f.send(event());
    await f.latest((row) => row.activity?.completion?.confirmed === 200);
    assertEquals(f.waits(), before + 1);
    assertEquals(f.errors, []);
  });
}
