// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type {
  Admission,
  InstanceID,
  ReportPort,
  SessionFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { OpencodeV1Adapter } from "../adapter.ts";
import { Client } from "../client.ts";
import { sessionDirectory } from "../directory.ts";
import { hasFailureEvidence } from "../errors.ts";
import { mapIndex, mapSession, mergeV1HydratedMetadata } from "../map.ts";
import { sessionFact } from "../report-facts.ts";
import { sessionReads } from "../sessions.ts";

Deno.test("V1 contract reads preserve the native root scope and list authority", async function testRootList() {
  const raw = {
    id: "ses_root",
    title: "Root",
    directory: "/work",
    projectID: "project",
    time: { created: 1, updated: 2 },
  };
  const child = {
    ...raw,
    id: "ses_child",
    parentID: "ses_root",
    title: "Child",
  };
  const client = new Client(cfg().harness, function fetcher(request) {
    const url = new URL(String(request));
    assertEquals(url.pathname, "/session/ses_root/children");
    assertEquals(url.searchParams.get("directory"), "/work");
    return Promise.resolve(Response.json([child]));
  });
  const dir = sessionDirectory(function cached() {
    return raw.directory;
  }, function getNative() {
    return Promise.resolve(raw);
  });
  const id = "opcv1-ses_root" as SessionID;
  const signal = new AbortController().signal;
  const reads = sessionReads(client, dir, {
    session() {
      return Promise.resolve({
        ...mapSession(raw),
        revert: {
          boundaryID: "msg_1",
          messageIDs: ["msg_1"],
          files: [],
          prompt: {
            input: "Inspect source",
            time: 1,
            mode: "normal",
            parts: [
              { kind: "file", source: "path", path: "a.ts" },
              {
                kind: "file",
                source: "path",
                path: "b.ts",
                range: { start: 2 },
              },
              {
                kind: "file",
                source: "path",
                path: "c.ts",
                range: { start: 2, end: 3 },
              },
            ],
          },
        },
      });
    },
  }, function list(input, passedSignal) {
    assertEquals(passedSignal, signal);
    assertEquals(input, {
      directory: "/work",
      parentID: null,
      query: "Root",
      before: "previous",
      limit: 1,
    });
    return Promise.resolve({
      items: [mapIndex(raw)],
      older: "next",
      generation: "native-generation",
    });
  });
  const workspace = { kind: "directory", path: "/work" } as const;
  const call = { signal };
  const listed = await reads.list({
    workspace,
    rootsOnly: true,
    query: "Root",
    cursor: "previous",
    limit: 1,
  }, call);
  assertEquals(
    listed.items.map(function key(fact) {
      return fact.id;
    }),
    [id],
  );
  assertEquals([listed.cursor, listed.sourceGeneration], [
    "next",
    "native-generation",
  ]);
  const identity = await reads.identities({ ids: [id, id] }, call);
  assertEquals(identity.items.length, 1);
  assertEquals(identity.items[0].workspace, workspace);
  const { session } = await reads.get({ id }, call);
  assertEquals(session.revert?.boundaryID, "msg_1");
  assertEquals(session.revert?.prompt?.parts, [
    { kind: "file", source: "path", path: "a.ts" },
    { kind: "file", source: "path", path: "b.ts", from: 2 },
    { kind: "file", source: "path", path: "c.ts", range: { start: 2, end: 3 } },
  ]);
  const family = await reads.children({ id }, call);
  assertEquals(family.items[0].parentID, id);
});

Deno.test("V1 hasFailureEvidence and mergeV1HydratedMetadata preserve real failures, strip undefined keys, and keep work coherent", () => {
  assertEquals(hasFailureEvidence(undefined), false);
  assertEquals(hasFailureEvidence({ revision: 0, observations: [] }), false);
  assertEquals(hasFailureEvidence({ revision: 1, observations: [] }), true);
  assertEquals(
    hasFailureEvidence({
      revision: 0,
      observations: [{ id: "o1", source: "event", message: "boom" }],
    }),
    true,
  );
  assertEquals(
    hasFailureEvidence({
      revision: 0,
      currentRequestID: "req-1",
      observations: [],
    }),
    true,
  );

  const raw = {
    id: "ses_1",
    title: "Hydrated",
    directory: "/work",
    projectID: "proj",
    time: { created: 10, updated: 20 },
  };
  const mapped = mapIndex(raw);

  // Cold cache + cold empty SessionErrors snapshot -> no errorState, no cleared: ["failure"], no withdrawn: ["completion"], empty work on current idle.
  const coldIdle = mergeV1HydratedMetadata(
    mapped,
    undefined,
    { authority: "current", status: "idle" },
    { revision: 0, observations: [] },
  );
  assertEquals(coldIdle.activityAuthority, "current");
  assertEquals(coldIdle.status, "idle");
  assertEquals(coldIdle.attention.errorState, undefined);
  assertEquals(coldIdle.activity?.work, { keys: [], fresh: false, items: [] });
  assertEquals("completion" in (coldIdle.activity ?? {}), false);
  const coldFact = sessionFact(coldIdle);
  assertEquals(coldFact.cleared, undefined);
  assertEquals(coldFact.activity?.withdrawn, undefined);

  // Warm busy cache -> current idle clears work cleanly without emitting withdrawn: ["completion"].
  const warmBusy = {
    ...mapped,
    timeUpdated: 50,
    status: "busy" as const,
    activityAuthority: "current" as const,
    activity: {
      terminal: 15,
      completion: undefined,
      delivered: undefined,
      work: {
        keys: ["execution:1:opcv1-ses_1"],
        fresh: true,
        items: [{
          id: "execution:1:opcv1-ses_1",
          kind: "execution" as const,
          label: "Execution",
          title: "Hydrated",
          startedAt: 40,
        }],
      },
    },
    attention: {
      permissions: 1,
      questions: 2,
      childPermissions: 0,
      childQuestions: 0,
      errorState: {
        revision: 3,
        observations: [{ id: "e1", source: "event" as const, message: "err" }],
      },
      error: "err",
    },
  };
  const transitionedIdle = mergeV1HydratedMetadata(
    mapped,
    warmBusy,
    { authority: "current", status: "idle" },
    { revision: 0, observations: [] },
  );
  assertEquals(transitionedIdle.timeUpdated, 50);
  assertEquals(transitionedIdle.status, "idle");
  assertEquals(transitionedIdle.activity?.work, {
    keys: [],
    fresh: false,
    items: [],
  });
  assertEquals(transitionedIdle.attention.permissions, 1);
  assertEquals(transitionedIdle.attention.error, "err");
  assertEquals(sessionFact(transitionedIdle).activity?.withdrawn, undefined);

  // Current retry preserves retry payload.
  const retrying = mergeV1HydratedMetadata(mapped, warmBusy, {
    authority: "current",
    status: "retry",
    retry: { attempt: 2, message: "rate limit", next: 99 },
  });
  assertEquals(retrying.status, "retry");
  assertEquals(retrying.retry, {
    attempt: 2,
    message: "rate limit",
    next: 99,
  });

  // Stale status preserves prior status/retry and marks work.fresh = false without withdrawn completion.
  const stale = mergeV1HydratedMetadata(mapped, warmBusy, {
    authority: "stale",
  });
  assertEquals(stale.activityAuthority, "stale");
  assertEquals(stale.status, "busy");
  assertEquals(stale.activity?.work?.fresh, false);
  assertEquals(stale.activity?.work?.keys, ["execution:1:opcv1-ses_1"]);
  assertEquals(sessionFact(stale).activity?.withdrawn, undefined);
});

test("V1 sessions.get hydrate uses control lane, shares #withEvidence, clears work on idle, and does not poison cache on stale status", async () => {
  const lanes: string[] = [];
  const admission: Admission = {
    acquire({ lane }) {
      lanes.push(lane);
      return Promise.resolve({ release() {} });
    },
  };
  const reports: SessionFact[] = [];
  let pushEvent!: (payload: Record<string, unknown>) => void;
  let statusMode: "busy" | "idle" | "fail" = "busy";
  const now = Date.now();
  const raw = {
    id: "ses_h",
    title: "Initial",
    directory: "/work",
    projectID: "p",
    time: { created: now - 1000, updated: now },
    version: "1.19.3",
  };
  let connected = false;
  let streamNum = 0;
  const report: ReportPort = {
    open() {
      return { stream: `s-${++streamNum}` as StreamID };
    },
    close() {},
    status(input) {
      if (input.state === "connected") connected = true;
    },
    sessions(input) {
      if (input.upsert) reports.push(...input.upsert);
    },
    projects() {},
    transcript() {},
    requests() {},
  };
  const settings = cfg();
  const root = await tempDir("v1-hydrate-");
  const adapter = new OpencodeV1Adapter(
    {
      ...settings,
      harness: { ...settings.harness, db: join(root, "missing.db") },
      report,
      context: { admission },
    },
    (request, init) => {
      const url = new URL(
        request instanceof Request ? request.url : String(request),
      );
      switch (url.pathname) {
        case "/global/health":
          return Promise.resolve(Response.json({ version: "1.19.3" }));
        case "/global/event":
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  const enc = new TextEncoder();
                  pushEvent = (payload) => {
                    controller.enqueue(
                      enc.encode(`data: ${JSON.stringify({ payload })}\n\n`),
                    );
                  };
                  pushEvent({ type: "server.connected", properties: {} });
                  init?.signal?.addEventListener("abort", () => {
                    try {
                      controller.close();
                    } catch { /* closed */ }
                  }, { once: true });
                },
              }),
            ),
          );
        case "/experimental/session":
          return Promise.resolve(Response.json([raw]));
        case "/project":
        case "/permission":
        case "/question":
          return Promise.resolve(Response.json([]));
        case "/session/status":
          if (statusMode === "fail") {
            return Promise.resolve(new Response("boom", { status: 503 }));
          }
          return Promise.resolve(
            Response.json(
              statusMode === "busy" ? { ses_h: { type: "busy" } } : {},
            ),
          );
        case "/session/ses_h":
          return Promise.resolve(Response.json(raw));
        default:
          return Promise.resolve(new Response(null, { status: 404 }));
      }
    },
  );
  const id = "opcv1-ses_h" as SessionID;
  const { signal } = new AbortController();

  // Safe even before start() when #controller is undefined.
  statusMode = "idle";
  const preStart = (await adapter.sessions.get({ id, purpose: "hydrate" }, {
    signal,
  })).session;
  assertEquals(preStart.activityAuthority, "current");
  assertEquals(preStart.activity?.state, "idle");
  assertEquals(preStart.activity?.work, { keys: [], fresh: false, items: [] });
  assertEquals(preStart.activity?.withdrawn, undefined);

  await adapter.start({
    environment: { id: "test" as InstanceID, epoch: 1, facets: {} },
    settings: {},
    retainedSessions: [id],
  }, { signal });
  try {
    await waitFor(
      () => connected,
      Boolean,
    );
    lanes.length = 0;

    // 1. Live busy hydrate on control lane records fresh execution work.
    statusMode = "busy";
    const busyFact = (await adapter.sessions.get({ id, purpose: "hydrate" }, {
      signal,
    })).session;
    assertEquals(lanes, ["control", "control"]);
    assertEquals(busyFact.activityAuthority, "current");
    assertEquals(busyFact.activity?.state, "busy");
    assertEquals(busyFact.activity?.work?.fresh, true);
    assert(busyFact.activity?.work?.keys.length === 1);

    // 2. Failed /session/status hydrate returns stale without withdrawn completion
    // or work.fresh: true, and does NOT poison #cache so subsequent session.updated
    // SSE keeps activityAuthority: "current".
    statusMode = "fail";
    const staleFact = (await adapter.sessions.get({ id, purpose: "hydrate" }, {
      signal,
    })).session;
    assertEquals(staleFact.activityAuthority, "stale");
    assertEquals(staleFact.activity?.state, "busy");
    assertEquals(staleFact.activity?.work?.fresh, false);
    assertEquals(staleFact.activity?.withdrawn, undefined);

    const beforeCount = reports.length;
    pushEvent({
      type: "session.updated",
      properties: {
        info: {
          ...raw,
          title: "Updated via SSE",
          time: { created: now - 1000, updated: now + 50 },
        },
      },
    });
    await waitFor(
      () =>
        reports.slice(beforeCount).find((fact) =>
          fact.title === "Updated via SSE"
        ),
      Boolean,
    );
    const sseUpdated = reports.slice(beforeCount).find((fact) =>
      fact.title === "Updated via SSE"
    )!;
    assertEquals(sseUpdated.activityAuthority, "current");

    // 3. Live busy -> idle hydrate clears work cleanly without contradictory work.keys,
    // and triggers #confirmCompletion when a live terminal candidate arrived while busy.
    const terminalAt = now + 100;
    pushEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg_done",
          sessionID: "ses_h",
          role: "assistant",
          agent: "build",
          providerID: "fake",
          modelID: "m1",
          finish: "stop",
          time: { created: now, completed: terminalAt },
        },
      },
    });
    await waitFor(
      () => reports.some((fact) => fact.updated === terminalAt),
      Boolean,
    );
    const beforeConfirmReports = reports.length;
    statusMode = "idle";
    const idleFact = (await adapter.sessions.get({ id, purpose: "hydrate" }, {
      signal,
    })).session;
    assertEquals(idleFact.activityAuthority, "current");
    assertEquals(idleFact.activity?.state, "idle");
    assertEquals(idleFact.activity?.work?.keys, []);
    assertEquals(idleFact.activity?.work?.items, []);
    await waitFor(
      () =>
        reports.slice(beforeConfirmReports).some((fact) =>
          fact.id === id && fact.activity?.completion?.confirmed === terminalAt
        ),
      Boolean,
    );

    // 4. ID mismatch rejects with session error.
    const mismatchReads = sessionReads(
      adapter.client,
      sessionDirectory(() => "/work", () => Promise.resolve(raw)),
      {
        session: () => Promise.reject(new Error("should not call transcript")),
      },
      () => Promise.reject(new Error("unused")),
      () =>
        adapter.sessions.get({
          id: "opcv1-other" as SessionID,
          purpose: "hydrate",
        }, {
          signal,
        }).then((r) => r.session),
    );
    await assertRejects(() =>
      mismatchReads.get(
        { id: "opcv1-other" as SessionID, purpose: "hydrate" },
        {
          signal,
        },
      )
    );
  } finally {
    await adapter.stop();
  }
});
