// SPDX-License-Identifier: LGPL-3.0-only
import {
  observedCatalogIndex,
  testPublication,
} from "../../../tests/support/transcript-publication.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { RequestsReport, SessionID } from "@otk/contract";
import type { OpencodeV2ServerAdapter } from "../adapter.ts";
import { registration } from "../registration.ts";
import type { V2Event } from "../stream.ts";
import type { SessionFacts } from "../metadata.ts";
import { reportedReads } from "../../../core/reports/reads.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { bounded, tempDir, test } from "../../../tests/support/resources.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import { hydratedFacts } from "../hydrated-facts.ts";
import { resources } from "../../../tests/support/resources.ts";
import { v2TerminalReader } from "../../../tests/support/v2-terminal-reader.ts";

async function fixture(options?: {
  digest?: Parameters<typeof hostedFixture>[2]["digest"];
  terminalHistory?: string;
  stored?: SessionFacts[];
  retainedSessions?: string[];
  publish?: Parameters<typeof observedCatalogIndex>[0];
  nativeReady?(): void;
  cold?: {
    permissions: Parameters<
      OpencodeV2ServerAdapter["pending"]["replacePermissions"]
    >[1];
    message: { path: string; respond(): Promise<Response> };
    setup(adapter: OpencodeV2ServerAdapter): void;
  };
}) {
  const cold = options?.cold;
  const root = await tempDir("dispatch-lag-"), settings = cfg();
  const index = observedCatalogIndex(options?.publish),
    calls: string[] = [],
    events: string[] = [];
  const permissionPublications: { id: string; ancestors: string[] }[] = [];
  const questionPublications: typeof permissionPublications = [];
  const native = {
    id: "ses_dispatch",
    title: "Initial",
    projectID: "project",
    parentID: undefined as string | undefined,
    location: { directory: "/repo" },
    time: { created: 1, updated: 1, busy: undefined as number | undefined },
  };
  const sessions = new Map([[native.id, native]]);
  let hold: Promise<void> | undefined;
  let activeHold: Promise<void> | undefined;
  let inventoryHold: Promise<void> | undefined;
  const locations: { directory: string }[] = cold ? [native.location] : [];
  let publications = 0;
  const historyComplete = Promise.withResolvers<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") {
        await activeHold;
        return Response.json({
          data: native.time.busy ? { [native.id]: {} } : {},
        });
      }
      if (path === "/api/project") {
        return Response.json(
          options?.terminalHistory
            ? [{ id: "project", canonical: "/repo" }]
            : [],
        );
      }
      if (path === "/api/debug/location") return Response.json(locations);
      if (path === "/api/permission/request") {
        await inventoryHold;
        return Response.json({ data: cold?.permissions ?? [] });
      }
      if (path === "/api/form" || path === "/api/shell") {
        return Response.json({ data: [] });
      }
      const session = sessions.get(path.slice("/api/session/".length));
      if (session && path.startsWith("/api/session/")) {
        if (session === native) await hold;
        return Response.json({ data: session });
      }
      if (path === "/api/session/ses_dispatch/message") {
        return Response.json({ data: [], cursor: {} });
      }
      if (cold?.message.path === path) return await cold.message.respond();
      if (path.startsWith("/api/session/ses_dispatch/message/")) {
        return Response.json(
          { _tag: "MessageNotFoundError", message: "missing" },
          { status: 404 },
        );
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(value) {
              controller = value;
              value.enqueue(new TextEncoder().encode(
                'data: {"type":"server.connected","data":{}}\n\n',
              ));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = root + "/service.json";
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const diagnostics: unknown[] = [];
  function diagnostic(error: unknown) {
    diagnostics.push(error);
  }
  const config = {
    serviceFile,
    harness: settings.harness,
    messages: settings.messages,
  };
  const reader = options?.terminalHistory
    ? v2TerminalReader(root, serviceFile, index)
    : undefined;
  if (reader) {
    resources().defer("native terminal history", () => reader.db.close());
    reader.db.exec(options!.terminalHistory!);
  }
  const digest = reader?.digest ?? options?.digest;
  const publication = testPublication(settings.messages);
  const records = options?.stored && openReaderStorage(`${root}/adapter`);
  if (records) {
    resources().defer("adapter records", records.close);
    await hydratedFacts(
      records.storage,
      JSON.stringify([
        `http://127.0.0.1:${server.addr.port}`,
        42,
        "2.2.6",
      ]),
    ).remember(options!.stored!, new AbortController().signal);
  }
  const { core, native: adapter } = hostedFixture(
    registration,
    { ...config, nativeDbPath: reader?.path },
    {
      diagnostic,
      digest,
      nativeDbPath: reader?.path,
      ownDigest: true,
      adapterStorage: records && (() => records.storage),
    },
    publication,
    undefined,
    diagnostic,
  );
  const original = adapter.transcript.event.bind(adapter.transcript);
  adapter.transcript.event = async (event) => {
    events.push(event.type);
    await original(event);
  };
  cold?.setup(adapter);
  const starting = core.start({
    index,
    retainedSessions: options?.retainedSessions,
    connection(state) {
      if (state === "connected") options?.nativeReady?.();
    },
    indexReset: (entries) => {
      publications += entries.length;
      index.resetMetadata(entries);
      for (const entry of entries) options?.publish?.(entry);
    },
    indexRemove: (id) => index.remove(id),
    content(id, op) {
      if (op.op === "permission.upsert") {
        permissionPublications.push({ id, ancestors: index.ancestors(id) });
      }
      if (op.op === "question.upsert") {
        questionPublications.push({ id, ancestors: index.ancestors(id) });
      }
    },
    invalidate() {},
    bootstrapComplete() {
      historyComplete.resolve();
    },
    indexUpsert: (entry) => {
      publications++;
      index.upsertMetadata(entry);
      options?.publish?.(entry);
    },
  });
  if (cold) {
    void starting.catch(function deferStartupFailureToTest() {});
  } else {
    await starting;
    index.upsertMetadata({
      id: "opcv2-ses_dispatch",
      title: "Initial",
      projectID: "project",
      directory: "/repo",
      timeCreated: 1,
      timeUpdated: 1,
      archived: false,
      status: "idle",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    calls.length = 0;
  }
  const send = (event: V2Event) =>
    controller.enqueue(new TextEncoder().encode(
      `data: ${JSON.stringify(event)}\n\n`,
    ));
  return {
    adapter,
    historyComplete: historyComplete.promise,
    core,
    starting,
    locations,
    get publications() {
      return publications;
    },
    index,
    calls,
    events,
    permissionPublications,
    questionPublications,
    sessions,
    native,
    reader,
    diagnostics,
    send,
    closeStream() {
      controller.close();
    },
    hold(value: Promise<void> | undefined) {
      hold = value;
    },
    holdInventory(value: Promise<void> | undefined) {
      inventoryHold = value;
    },
    holdActive(value: Promise<void> | undefined) {
      activeHold = value;
    },
    async close() {
      await core.stop();
      await server.shutdown();
    },
  };
}

test("V2 resync never publishes older legacy proof over newer explicit ambiguity", async () => {
  const parent: SessionFacts = {
    id: "ses_parent",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 2 },
  };
  const child: SessionFacts = {
    ...parent,
    id: "ses_child",
    parentID: parent.id,
    time: { ...parent.time, idle: 10 },
    runID: "msg_idle",
    outcome: "succeeded",
    legacyAcknowledgement: { terminal: 10, runID: "msg_idle" },
  };
  const control = { ...child, id: "ses_history_only" };
  const receipts: unknown[] = [];
  const f = await fixture({
    terminalHistory: `
      INSERT INTO project VALUES ('project','/repo');
      INSERT INTO session_v2 VALUES
        ('ses_parent','project','/repo','ses_root',1,2,NULL,NULL,'Parent'),
        ('ses_root','project','/repo',NULL,1,3,NULL,NULL,'Nonterminal ancestor'),
        ('ses_child','project','/repo','ses_parent',1,2,10,'succeeded','Ambiguous'),
        ('ses_history_only','project','/repo','ses_parent',1,2,10,'succeeded','History only');
      INSERT INTO session_message VALUES
        ('msg_idle','ses_child','idle',1,10,10,'{"outcome":"succeeded"}'),
        ('msg_idle','ses_history_only','idle',1,10,10,'{"outcome":"succeeded"}'),
        ('msg_receipt','ses_parent','synthetic',1,12,12,
          '{"metadata":{"source":"subagent","state":"completed","childID":"ses_history_only"}}');`,
    stored: [{ ...child, legacyAcknowledgement: null }],
    retainedSessions: [`opcv2-${child.id}`],
    publish(entry) {
      if (entry.id === `opcv2-${child.id}`) {
        const receipt = entry.activity?.legacyAcknowledgement;
        if (!receipts.length || !Object.is(receipts.at(-1), receipt)) {
          receipts.push(receipt);
        }
      }
    },
  });
  try {
    await until(() => !!f.index.getMetadata(`opcv2-${control.id}`));
    assertEquals(f.reader!.starts, 1);
    assertEquals(f.index.ancestors(`opcv2-${control.id}`), [
      "opcv2-ses_parent",
      "opcv2-ses_root",
    ]);
    assertEquals(
      f.index.getMetadata("opcv2-ses_root")?.activity?.terminal,
      undefined,
    );
    assertEquals(
      f.index.getMetadata(`opcv2-${control.id}`)?.activity
        ?.legacyAcknowledgement,
      control.legacyAcknowledgement,
    );
    assertEquals(
      f.index.getMetadata(`opcv2-${child.id}`)?.activity?.legacyAcknowledgement,
      null,
    );
    assertEquals(receipts, [null]);
    await until(() =>
      !!f.index.getMetadata(`opcv2-${control.id}`)?.activity?.delivered
    );
    assertEquals(
      f.index.getMetadata(`opcv2-${control.id}`)?.activity?.delivered,
      {
        parentID: "opcv2-ses_parent",
        receipt: "msg_receipt",
        terminal: 10,
        runID: "msg_idle",
      },
    );
    await f.adapter.stream.ports.event(
      { type: "project.updated", created: 40, data: {} },
      f.adapter.stream.client,
      new AbortController().signal,
      1,
    );
    assertEquals(f.reader!.starts, 1);
    const deleted = "opcv2-ses_deleted";
    const idle = "opcv2-ses_unrelated";
    const current = f.index.getMetadata("opcv2-ses_root")!;
    f.index.upsertMetadata({ ...current, id: idle, title: "Retained idle" });
    f.index.upsertMetadata({ ...current, id: deleted, title: "Deleted" });
    f.index.applyDigest({
      id: deleted,
      revision: 1,
      summary: { state: "unavailable", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 30, how: "provider" },
    });
    f.reader!.db.exec(`
      INSERT INTO session_v2 VALUES
        ('ses_deleted','project','/repo',NULL,1,40,40,'failed','Stale history'),
        ('ses_reconnect','project','/repo',NULL,1,40,40,'failed','Reconnect');
    `);
    f.closeStream();
    await until(() => !!f.index.getMetadata("opcv2-ses_reconnect"));
    assertEquals(f.reader!.starts, 2);
    assertEquals(
      f.index.getMetadata("opcv2-ses_reconnect")?.activity?.outcome,
      "failed",
    );
    assertEquals(f.index.get(deleted)?.deleted, { at: 30, how: "provider" });
    assertEquals(f.index.getMetadata(idle)?.title, "Retained idle");
    assertEquals(receipts, [null]);
  } finally {
    await f.close();
  }
});

async function until(check: () => boolean) {
  const end = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > end) {
      throw new Error("Dispatch observation timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type PublishedRow = Parameters<
  NonNullable<Parameters<typeof observedCatalogIndex>[0]>
>[0];

test("V2 native admission stays visible until the execution projection takes over", async () => {
  const publications: PublishedRow[] = [];
  const f = await fixture({
    retainedSessions: ["opcv2-ses_dispatch"],
    publish: (entry) => publications.push(entry),
  });
  const hold = Promise.withResolvers<void>();
  const sessionID = f.native.id;
  const work = (entry?: PublishedRow) =>
    entry?.activity?.completion?.continuation?.includes("native-admission") ||
    entry?.status === "busy";
  const started = "session.execution.started";
  try {
    await bounded("historical catch-up", f.historyComplete);
    f.send({
      type: "session.inbox.enqueued",
      data: { sessionID, inboxID: "msg_prompt" },
    });
    await until(() => work(publications.at(-1)));
    const first = publications.length - 1;
    f.send({
      type: "session.inbox.delivered",
      data: { sessionID, inboxID: "msg_prompt" },
    });
    const reads = f.calls.filter((path) =>
      path === "/api/session/active"
    ).length;
    f.native.time.busy = 10;
    f.holdActive(hold.promise);
    f.send({ type: started, created: 10, data: { sessionID } });
    await until(() =>
      f.calls.filter((path) => path === "/api/session/active").length > reads
    );
    assertEquals(work(publications.at(-1)), true);
    hold.resolve();
    await until(() => publications.at(-1)?.status === "busy");
    assertEquals(publications.slice(first).every(work), true);
    assertEquals(publications.at(-1)?.activity?.completion, undefined);

    f.send({
      type: "session.inbox.enqueued",
      data: { sessionID, inboxID: "msg_steer" },
    });
    await until(() =>
      publications.at(-1)?.activity?.completion?.continuation?.includes(
        "native-admission",
      ) === true
    );
    f.send({
      type: "session.inbox.delivered",
      data: { sessionID, inboxID: "msg_steer" },
    });
    await until(() => publications.at(-1)?.activity?.completion === undefined);
    assertEquals(publications.slice(first).every(work), true);
  } finally {
    hold.resolve();
    await f.close();
  }
});

test("V2 enriches cold inventory shell permissions before generation readiness", async function testColdPermissionDetail() {
  const allowReady = Promise.withResolvers<void>();
  const allowResponse = Promise.withResolvers<void>();
  const readsArrived = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  const reports: RequestsReport[] = [];
  const enrichment = new Map<string, Promise<void>>();
  const pending = {
    id: "per_cold",
    sessionID: "ses_dispatch",
    action: "shell",
    resources: ["printf"],
    source: { type: "tool" as const, messageID: "msg_cold", id: "call_cold" },
  };
  const settled = { ...pending, id: "per_settled" };
  const detail = {
    kind: "bash" as const,
    command: "printf cold",
    cwd: "/repo",
  };
  let reads = 0;
  const f = await fixture({
    cold: {
      permissions: [pending, settled],
      message: {
        path: "/api/session/ses_dispatch/message/msg_cold",
        async respond() {
          if (++reads === 2) readsArrived.resolve();
          await allowResponse.promise;
          return Response.json({
            data: {
              id: pending.source.messageID,
              type: "assistant",
              time: { created: 1 },
              content: [{
                type: "tool",
                id: pending.source.id,
                name: "shell",
                state: {
                  status: "running",
                  input: { command: detail.command, cwd: detail.cwd },
                  metadata: {},
                },
              }],
            },
          });
        },
      },
      setup(adapter) {
        const report = adapter.config.report;
        const requests = report.requests.bind(report);
        report.requests = function observeRequests(input) {
          reports.push(input);
          requests(input);
          if (input.remove?.includes(settled.id)) removed.resolve();
        };
        const ports = adapter.stream.ports;
        const resync = ports.resync.bind(ports);
        ports.resync = async function holdReadiness(
          client,
          signal,
          generation,
        ) {
          const commit = await resync(client, signal, generation);
          return async function commitBeforeReady() {
            await commit();
            await allowReady.promise;
          };
        };
        // Join the original background tasks without issuing a legacy list.
        const enrich = adapter.pending.enrichPermission.bind(adapter.pending);
        adapter.pending.enrichPermission = function trackEnrichment(
          id,
          signal,
        ) {
          const task = enrich(id, signal);
          if (task) enrichment.set(id, task);
          return task;
        };
      },
    },
  });
  function details(id: string) {
    return reports.flatMap(function permissionDetails(report) {
      return (report.upsert ?? []).flatMap(function requestDetail(request) {
        return request.kind === "permission" && request.id === id
          ? [request.detail]
          : [];
      });
    });
  }
  const generic = { kind: "generic" as const, summary: "printf" };
  try {
    await bounded("cold permission message reads", readsArrived.promise);
    assertThrows(function reconciledClientIsNotReady() {
      return f.adapter.stream.client;
    });
    assertEquals(details(pending.id), [generic]);
    assertEquals(details(settled.id), [generic]);
    allowReady.resolve();
    await bounded("generation ready while shell detail is held", f.starting);
    f.send({
      type: "permission.replied",
      created: 2,
      data: {
        sessionID: settled.sessionID,
        requestID: settled.id,
        reply: "once",
      },
    });
    await bounded("cold permission removed", removed.promise);
    const pendingTask = enrichment.get(pending.id);
    const settledTask = enrichment.get(settled.id);
    assert(pendingTask && settledTask);
    allowResponse.resolve();
    await bounded(
      "cold permission enrichment settled",
      Promise.all([pendingTask, settledTask]),
    );
    assertEquals(details(pending.id), [generic, detail]);
    assertEquals(
      details(settled.id),
      [generic],
      "Late detail cannot resurrect",
    );
    assertEquals(reads, 2);
    assertEquals(f.diagnostics, []);
  } finally {
    allowResponse.resolve();
    allowReady.resolve();
    await f.close();
  }
});

test("V2 permission burst is incremental and does not put inventories or history before transcript delivery", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 60; i++) {
      f.send({
        type: "permission.asked",
        data: {
          sessionID: "ses_dispatch",
          id: `per_${i}`,
          action: "read",
          resources: ["README.md"],
        },
      });
      f.send({
        type: "permission.replied",
        created: 10 + i,
        data: {
          sessionID: "ses_dispatch",
          requestID: `per_${i}`,
          reply: "once",
        },
      });
    }
    f.send({
      type: "session.message.content.updated",
      data: {
        sessionID: "ses_dispatch",
        messageID: "msg_marker",
      },
    });
    await bounded(
      "transcript marker after permission burst",
      until(() => f.events.includes("session.message.content.updated")),
    );
    assertEquals(
      f.calls.every((path) => path === "/api/session/ses_dispatch") &&
        f.calls.length <= 1,
      true,
      "At most one deduped owner lookup (B2); no per-permission inventory, family, or body read",
    );
    assertEquals(
      f.events.filter((type) => type === "permission.replied").length,
      60,
    );
    assertEquals(
      f.index.getMetadata("opcv2-ses_dispatch")?.attention.permissions,
      0,
    );
    assertEquals(
      (await f.adapter.pending.contract.permissions.list(
        { id: "opcv2-ses_dispatch" as SessionID },
        { signal: new AbortController().signal },
      )).items.length,
      0,
    );
    assertEquals(
      (await f.adapter.transcript.requests.get("opcv2-ses_dispatch", "per_59"))
        ?.outcome?.role,
      "context",
    );
    assertEquals(f.diagnostics, []);
  } finally {
    await f.close();
  }
});

test("V2 requests that arrive during an owner lookup share its answer", async () => {
  const f = await fixture(), release = Promise.withResolvers<void>();
  const lookups = () =>
    f.calls.filter((path) => path === "/api/session/ses_dispatch").length;
  const ask = (id: string) =>
    f.send({
      type: "permission.asked",
      data: {
        sessionID: "ses_dispatch",
        id,
        action: "read",
        resources: ["README.md"],
      },
    });
  try {
    f.hold(release.promise);
    ask("per_first");
    await until(() => lookups() === 1);
    ask("per_during");
    await until(() =>
      f.events.filter((type) => type === "permission.asked").length === 2
    );
    release.resolve();
    await until(() => [...f.adapter.pending.routes()].length === 2);
    // The rename's own read runs after everything queued before it.
    f.native.title = "Renamed after the lookup";
    f.send({ type: "session.renamed", data: { sessionID: "ses_dispatch" } });
    await until(() =>
      f.index.getMetadata("opcv2-ses_dispatch")?.title === f.native.title
    );
    assertEquals(lookups(), 2);
    assertEquals([...f.adapter.pending.unlocatedOwners()], []);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("V2 metadata refresh coalesces off dispatch and only publishes the newest keyed state", async () => {
  const f = await fixture(), release = Promise.withResolvers<void>();
  try {
    f.hold(release.promise);
    f.send({ type: "session.renamed", data: { sessionID: "ses_dispatch" } });
    await until(() => f.calls.includes("/api/session/ses_dispatch"));
    for (let i = 0; i < 60; i++) {
      f.send({ type: "session.renamed", data: { sessionID: "ses_dispatch" } });
    }
    f.send({
      type: "session.message.content.updated",
      data: {
        sessionID: "ses_dispatch",
        messageID: "msg_marker",
      },
    });
    await bounded(
      "transcript bypasses held metadata refresh",
      until(() => f.events.includes("session.message.content.updated")),
    );
    f.native.title = "Final native title";
    release.resolve();
    await until(() =>
      f.index.getMetadata("opcv2-ses_dispatch")?.title === f.native.title
    );
    assertEquals(
      f.calls.filter((path) => path === "/api/session/ses_dispatch").length,
      2,
    );
    assertEquals(
      f.calls.filter((path) => path.endsWith("/message")),
      [],
      "Metadata refresh never scans history",
    );
    assertEquals(f.diagnostics, []);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("V2 background inventory cannot retire or stale requests that arrived during its read", async () => {
  const f = await fixture(), release = Promise.withResolvers<void>();
  try {
    f.locations.push({ directory: "/repo" });
    f.holdInventory(release.promise);
    f.send({ type: "project.updated", data: {} });
    await until(() => f.calls.includes("/api/permission/request"));
    f.send({
      type: "permission.asked",
      data: {
        sessionID: "ses_dispatch",
        id: "per_new",
        action: "read",
        resources: ["README.md"],
      },
    });
    f.send({
      type: "form.created",
      data: {
        form: {
          sessionID: "ses_dispatch",
          id: "frm_new",
          title: "New form",
          fields: [],
        },
      },
    });
    f.send({
      type: "session.message.content.updated",
      data: {
        sessionID: "ses_dispatch",
        messageID: "msg_marker",
      },
    });
    await until(() => f.events.includes("session.message.content.updated"));
    const published = f.publications;
    release.resolve();
    await until(() =>
      f.calls.includes("/api/form") && f.publications > published
    );
    assertEquals(
      (await f.adapter.pending.contract.permissions.list(
        { id: "opcv2-ses_dispatch" as SessionID },
        { signal: new AbortController().signal },
      )).items.map((request) => request.id),
      ["per_new"],
    );
    const { items: forms } = await f.adapter.pending.contract.forms.list({
      id: "opcv2-ses_dispatch" as SessionID,
    }, { signal: new AbortController().signal });
    assertEquals(
      forms.map((request) => [request.id, request.fresh !== false]),
      [[
        "frm_new",
        true,
      ]],
    );
    assertEquals(
      f.index.getMetadata("opcv2-ses_dispatch")?.attention.permissions,
      1,
    );
    assertEquals(
      f.index.getMetadata("opcv2-ses_dispatch")?.attention.questions,
      1,
    );
    assertEquals(f.diagnostics, []);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("V2 deletion fences a held metadata refresh rather than reviving its session", async () => {
  const f = await fixture(), release = Promise.withResolvers<void>();
  try {
    f.hold(release.promise);
    f.send({ type: "session.renamed", data: { sessionID: "ses_dispatch" } });
    await until(() => f.calls.includes("/api/session/ses_dispatch"));
    f.send({ type: "session.deleted", data: { sessionID: "ses_dispatch" } });
    f.send({
      type: "session.message.content.updated",
      data: { sessionID: "ses_dispatch", messageID: "msg_marker" },
    });
    await until(() => f.events.includes("session.message.content.updated"));
    assertEquals(f.index.getMetadata("opcv2-ses_dispatch"), undefined);
    release.resolve();
    await f.core.stop();
    assertEquals(f.index.getMetadata("opcv2-ses_dispatch"), undefined);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("V2 pending attention follows topology learned outside native-event metadata refresh", async () => {
  const f = await fixture();
  try {
    const child = f.index.getMetadata("opcv2-ses_dispatch")!;
    const parent = { ...child, id: "opcv2-ses_parent", title: "Parent" };
    f.index.upsertMetadata(parent);
    f.send({
      type: "permission.asked",
      data: {
        sessionID: "ses_dispatch",
        id: "per_topology",
        action: "read",
        resources: ["README.md"],
      },
    });
    await until(() =>
      f.index.getMetadata(child.id)?.attention.permissions === 1
    );
    f.index.upsertMetadata({
      ...f.index.getMetadata(child.id)!,
      parentID: parent.id,
    });
    assertEquals(f.index.getMetadata(parent.id)?.attention.childPermissions, 1);
    f.index.upsertMetadata({
      ...f.index.getMetadata(child.id)!,
      parentID: undefined,
    });
    assertEquals(f.index.getMetadata(parent.id)?.attention.childPermissions, 0);
    assertEquals(f.index.getMetadata(child.id)?.attention.permissions, 1);
  } finally {
    await f.close();
  }
});

test("V2 pending permission waits for its native owner's routing topology", async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  try {
    const child = f.index.getMetadata("opcv2-ses_dispatch")!;
    const parent = { ...child, id: "opcv2-ses_parent", title: "Parent" };
    f.index.upsertMetadata(parent);
    f.index.remove(child.id);
    f.hold(release.promise);
    f.send({
      type: "permission.asked",
      location: { directory: child.directory },
      data: {
        sessionID: "ses_dispatch",
        id: "per_early",
        action: "read",
        resources: ["README.md"],
      },
    });
    await until(() => f.events.includes("permission.asked"));
    assertEquals(f.permissionPublications, []);
    f.index.upsertMetadata({ ...child, parentID: parent.id });
    assertEquals(f.permissionPublications, [
      { id: child.id, ancestors: [parent.id] },
    ]);
  } finally {
    release.resolve();
    await f.close();
  }
});

function askBoth(f: Awaited<ReturnType<typeof fixture>>, directory?: string) {
  const location = directory ? { directory } : undefined;
  const sessionID = f.native.id;
  f.send({
    type: "permission.asked",
    location,
    data: { sessionID, id: "per_route", action: "read", resources: ["file"] },
  });
  f.send({
    type: "form.created",
    location,
    data: {
      form: {
        sessionID,
        id: "frm_route",
        title: "Confirm",
        metadata: { kind: "question" },
        fields: [{ key: "q0", type: "string" }],
      },
    },
  });
}

test("V2 retains both kinds of request until keyed hydration supplies the unindexed owner's location", async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  try {
    const child = f.index.getMetadata("opcv2-ses_dispatch")!;
    const root = { ...child, id: "opcv2-ses_root" };
    f.index.upsertMetadata(root);
    f.index.remove(child.id);
    f.native.parentID = "ses_root";
    f.hold(release.promise);
    askBoth(f);
    await until(() => f.events.includes("form.created"));
    assertEquals(f.permissionPublications, []);
    assertEquals(f.questionPublications, []);
    release.resolve();
    await until(() => !!f.index.getMetadata(child.id));
    assertEquals(f.permissionPublications, [{
      id: child.id,
      ancestors: [root.id],
    }]);
    assertEquals(f.questionPublications, f.permissionPublications);
    assertEquals(f.index.getMetadata(root.id)?.attention.childPermissions, 1);
    assertEquals(f.index.getMetadata(root.id)?.attention.childQuestions, 1);
    assertEquals(
      f.calls.filter((p) =>
        p === "/api/permission/request" || p === "/api/form"
      ),
      [],
    );
  } finally {
    release.resolve();
    await f.close();
  }
});

test("V2 replays both descendant requests to the new recipient after an ancestor moves", async () => {
  const f = await fixture();
  try {
    const child = f.index.getMetadata("opcv2-ses_dispatch")!;
    const oldRoot = { ...child, id: "opcv2-ses_old" };
    const newRoot = { ...child, id: "opcv2-ses_new" };
    const parent = { ...child, id: "opcv2-ses_parent", parentID: oldRoot.id };
    f.index.upsertMetadata(oldRoot);
    f.index.upsertMetadata(newRoot);
    f.index.upsertMetadata(parent);
    f.index.upsertMetadata({ ...child, parentID: parent.id });
    askBoth(f, child.directory);
    await until(() => f.questionPublications.length === 1);
    assertEquals(f.permissionPublications.at(-1), {
      id: child.id,
      ancestors: [parent.id, oldRoot.id],
    });
    f.index.upsertMetadata({
      ...f.index.getMetadata(parent.id)!,
      parentID: newRoot.id,
    });
    assertEquals(f.permissionPublications.at(-1), {
      id: child.id,
      ancestors: [parent.id, newRoot.id],
    });
    assertEquals(
      f.questionPublications.at(-1),
      f.permissionPublications.at(-1),
    );
    assertEquals(f.index.getMetadata(oldRoot.id)?.attention.childQuestions, 0);
    assertEquals(f.index.getMetadata(newRoot.id)?.attention.childQuestions, 1);
    assertEquals(
      reportedReads(f.core)!.requestViews(oldRoot.id).filter(
        function permission(op) {
          return op.op === "permission.upsert";
        },
      ),
      [],
    );
    assertEquals(
      reportedReads(f.core)!.requestViews(oldRoot.id).filter(
        function question(op) {
          return op.op === "question.upsert";
        },
      ),
      [],
    );
  } finally {
    await f.close();
  }
});

test("V2 resolves a reported request owner's scalar location without reading history", async function testReportRouteScalar() {
  const f = await fixture();
  try {
    const child = f.index.getMetadata("opcv2-ses_dispatch")!;
    const parent = {
      ...child,
      id: "opcv2-ses_parent",
      parentID: "opcv2-ses_root",
    };
    f.index.upsertMetadata(parent);
    f.index.remove(child.id);
    f.native.parentID = "ses_parent";
    f.sessions.set("ses_root", {
      ...f.native,
      id: "ses_root",
      parentID: undefined,
    });
    askBoth(f, child.directory);
    await until(() => !!f.index.getMetadata(parent.parentID));
    assertEquals(
      f.calls.filter(function wasRequestRouteRead(path) {
        return path.startsWith("/api/session/");
      }),
      ["/api/session/ses_dispatch", "/api/session/ses_root"],
    );
  } finally {
    await f.close();
  }
});

test("V2 reconnect resync validates cached facts against native state so stale location is not published", async () => {
  const f = await fixture({
    stored: [{
      id: "ses_dispatch",
      projectID: "project",
      location: { directory: "/stale-dir" },
      time: { created: 1, updated: 2, busy: 5 },
    }],
    retainedSessions: ["opcv2-ses_dispatch"],
  });
  try {
    // Native session has moved to /fresh-dir while disconnected.
    f.native.location = { directory: "/fresh-dir" };
    f.closeStream();
    await until(() =>
      f.index.getMetadata("opcv2-ses_dispatch")?.directory === "/fresh-dir"
    );
    assertEquals(
      f.index.getMetadata("opcv2-ses_dispatch")?.directory,
      "/fresh-dir",
    );
  } finally {
    await f.close();
  }
});
