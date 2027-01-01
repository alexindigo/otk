// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
} from "@std/assert";
import type {
  Admission,
  ReportPort,
  SessionFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { v2TerminalReader } from "../../../tests/support/v2-terminal-reader.ts";
import { V2Client, V2MissingSession } from "../client.ts";
import { metadata, projectV2Metadata, reportedSession } from "../metadata.ts";
import { registration } from "../registration.ts";
import { hasFailureEvidence, sessionErrorMessage } from "../session-errors.ts";

const parent = "opcv2-ses_root" as SessionID;
const child = "opcv2-ses_child" as SessionID;
const missing = "opcv2-ses_missing" as SessionID;

function raw(id: string, parentID?: string) {
  return {
    id,
    title: id,
    projectID: "project",
    location: { directory: parentID ? "/other-checkout" : "/repo" },
    parentID,
    time: { created: 1, busy: 2, idle: 5, updated: 999 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function fixture(respond: (url: URL) => Response) {
  const abort = new AbortController();
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    1000,
    abort.signal,
    (request) =>
      Promise.resolve(
        respond(new URL(request instanceof Request ? request.url : request)),
      ),
  );
  const { harness, messages } = cfg();
  const { core, native: adapter } = hostedFixture(
    registration,
    { serviceFile: "", harness, messages },
    {},
    testPublication(messages),
  );
  Object.defineProperty(adapter.stream, "client", { value: client });
  return {
    adapter,
    core,
    signal: abort.signal,
    async close() {
      abort.abort();
      await client.join();
      await adapter.stop({ intent: "detach" }, {
        signal: new AbortController().signal,
      });
    },
  };
}

function page(data: unknown[], next?: string) {
  return Response.json({ data, cursor: next ? { next } : {} });
}

test("managed V2 identity reader preserves contract facts through the bounded worker transport", async function managedIdentities() {
  const root = await tempDir("managed-identities-");
  const serviceFile = `${root}/service.json`;
  const reader = v2TerminalReader(root, serviceFile, new IndexStore());
  const { db, digest } = reader;
  const { signal } = new AbortController();
  let sessionReads = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/project") {
        return Response.json([{ id: "p", canonical: "/fixture" }]);
      }
      if (path.startsWith("/api/session/")) sessionReads++;
      return new Response(null, { status: 404 });
    },
  );
  try {
    db.exec(`
      INSERT INTO project VALUES ('p','/fixture');
      INSERT INTO session_v2 VALUES
        ('ses_root','p','/fixture',NULL,1,2,NULL,NULL,'Parent'),
        ('ses_child','p','/fixture/child','ses_root',1,2,NULL,NULL,'Child');
    `);
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid: 42,
      }),
    );

    assertEquals(
      await digest.readMember({
        member: "identity.batch",
        input: { ids: [child] },
      }, signal),
      { served: false },
    );
    assertEquals(reader.starts, 0);
    assertEquals(
      await digest.readMember({
        member: "sessions.identities",
        input: { ids: [child, missing, parent, child] },
      }, signal),
      {
        served: true,
        value: {
          items: [{
            id: child,
            workspace: { kind: "directory", path: "/fixture/child" },
            parentID: parent,
          }, {
            id: parent,
            workspace: { kind: "directory", path: "/fixture" },
          }],
        },
      },
    );
    assertEquals(
      await digest.readMember({
        member: "sessions.identities",
        input: { ids: [missing] },
      }, signal),
      { served: true, value: { items: [] } },
    );
    assertEquals(reader.starts, 1);
    assertEquals(sessionReads, 0);
  } finally {
    await digest.stop();
    await server.shutdown();
    db.close();
  }
});

Deno.test("V2 contract rename returns authoritative native metadata after one fenced update", async function contractRename() {
  const requests: string[] = [];
  const { adapter, signal, close } = fixture(function respond(url) {
    requests.push(url.pathname);
    if (requests.length === 1) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/message")) return page([]);
    return Response.json({ data: { ...raw("ses_root"), title: "Confirmed" } });
  });
  try {
    const { session } = await adapter.capabilities["sessions.actions"]!
      .rename!({ id: parent, title: "Requested" }, { signal });
    assertObjectMatch(session, {
      id: parent,
      title: "Confirmed",
      workspace: { kind: "directory", path: "/repo" },
    });
    assertEquals(
      requests.filter((path) => path.endsWith("/ses_root")).length,
      2,
    );
  } finally {
    await close();
  }
});

Deno.test("V2 session identities keep exact qualified parents and skip only proven native absence", async function identities() {
  const requests: string[] = [];
  const { adapter, signal, close } = fixture(function respond(url) {
    requests.push(url.pathname);
    if (url.pathname.endsWith("ses_missing")) {
      return Response.json(
        { _tag: "SessionNotFoundError", message: "Missing" },
        { status: 404 },
      );
    }
    if (url.pathname.endsWith("ses_outage")) {
      return Response.json({ _tag: "UnknownError", message: "Unavailable" }, {
        status: 503,
      });
    }
    return Response.json({ data: raw("ses_child", "ses_root") });
  });
  try {
    assertEquals(
      await adapter.sessions.identities({ ids: [child, missing, child] }, {
        signal,
      }),
      {
        items: [{
          id: child,
          parentID: parent,
          workspace: { kind: "directory", path: "/other-checkout" },
        }],
      },
    );
    assertEquals(requests, [
      "/api/session/ses_child",
      "/api/session/ses_missing",
    ]);
    const absent = await assertRejects(() =>
      adapter.sessions.get({ id: missing }, { signal })
    );
    assertObjectMatch(absent as object, {
      outcome: "rejected",
      code: "session",
      facts: { status: 404 },
    });
    const native = await assertRejects(() =>
      adapter.readReportedSession(missing, signal)
    );
    assert(native instanceof V2MissingSession);
    const outage = await assertRejects(() =>
      adapter.sessions.identities({ ids: ["opcv2-ses_outage" as SessionID] }, {
        signal,
      })
    );
    assertObjectMatch(outage as object, {
      outcome: "unavailable",
      code: "native.unavailable",
      facts: { status: 503 },
    });
    assert(!("cause" in (outage as object)));
  } finally {
    await close();
  }
});

Deno.test("V2 session get preserves activity, selection, staged revert and pending location; send skips recency", async function get() {
  const limits: (string | null)[] = [];
  const { adapter, core, signal, close } = fixture(function respond(url) {
    if (url.pathname.endsWith("/message")) {
      limits.push(url.searchParams.get("limit"));
      return page([
        {
          id: "msg_idle",
          type: "idle",
          outcome: "failed",
          time: { created: 5 },
          error: { message: "Native failure" },
        },
        {
          id: "msg_base",
          type: "user",
          text: "exact prompt",
          time: { created: 8 },
        },
      ]);
    }
    return Response.json({
      data: {
        ...raw("ses_root"),
        outcome: "failed",
        agent: "native-agent",
        model: {
          providerID: "native-provider",
          id: "native-model",
          variant: "native-variant",
        },
        revert: {
          messageID: "msg_base",
          files: [{ file: "file.ts", additions: 1, deletions: 2 }],
        },
      },
    });
  });
  try {
    adapter.pending.acceptPermission(undefined, {
      id: "per_fixture",
      sessionID: "ses_root",
      action: "read",
      resources: ["file"],
    });
    assertEquals(adapter.pending.viewIDs(parent).permission, []);
    // An open purpose other than send is an ordinary read.
    const ordinary =
      (await adapter.sessions.get({ id: parent, purpose: "future" }, {
        signal,
      })).session;
    assertEquals(adapter.pending.viewIDs(parent).permission, ["per_fixture"]);
    const legacy = await core.getSession(parent, signal);
    assertEquals(ordinary.updated, 8);
    assertEquals(ordinary.updated, legacy.time.updated);
    assertEquals<unknown>(ordinary.revert, legacy.revert);
    assertEquals(ordinary.selection, legacy.selection);
    assertObjectMatch(ordinary, {
      selection: {
        agent: "native-agent",
        model: { provider: "native-provider", model: "native-model" },
        variant: "native-variant",
      },
      revert: {
        boundaryID: "msg_base",
        messageIDs: ["msg_base", "msg_idle"],
        files: [{ path: "file.ts", additions: 1, deletions: 2 }],
        prompt: { input: "exact prompt" },
      },
      activity: {
        terminal: {
          terminal: 5,
          outcome: "failed",
          failure: { facts: { reason: "Native failure" } },
        },
      },
    });
    const beforeSend = [...limits];
    const send =
      (await adapter.sessions.get({ id: parent, purpose: "send" }, { signal }))
        .session;
    assertEquals(send.updated, 5);
    assertEquals(send.revert, ordinary.revert);
    assertEquals(
      limits,
      beforeSend,
      "the staged record is shared, with no send recency scan",
    );
  } finally {
    await close();
  }
});

Deno.test("V2 revert reconstructs inline image mentions and leaves old image files tag-free", async () => {
  const mention = { start: 7, end: 26, text: "@pasted-image-1.png" };
  const file = { name: "pasted-image-1.png", mime: "image/png", data: "eA==" };
  const { adapter, signal, close } = fixture(function respond(url) {
    if (url.pathname.endsWith("/message")) {
      return page([{
        id: "msg_base",
        type: "user",
        text: `Review ${mention.text}`,
        time: { created: 8 },
        files: [{ ...file, mention }, { ...file, name: "old.png" }],
      }]);
    }
    return Response.json({
      data: {
        ...raw("ses_root"),
        revert: { messageID: "msg_base", files: [] },
      },
    });
  });
  try {
    const session =
      (await adapter.sessions.get({ id: parent, purpose: "future" }, {
        signal,
      })).session;
    assertEquals(session.revert?.prompt?.input, `Review ${mention.text}`);
    assertEquals(session.revert?.prompt?.parts, [
      { kind: "text", text: `Review ${mention.text}` },
      {
        kind: "file",
        source: "history",
        name: file.name,
        mime: file.mime,
        size: 1,
        messageID: "msg_base",
        partID: "file:0",
        mention,
      },
      {
        kind: "file",
        source: "history",
        name: "old.png",
        mime: file.mime,
        size: 1,
        messageID: "msg_base",
        partID: "file:1",
      },
    ]);
  } finally {
    await close();
  }
});

Deno.test("V2 session list shares paging and cache with legacy callers, without dropping roots-only scope", async function list() {
  const queries: Record<string, string>[] = [];
  const { adapter, core, signal, close } = fixture(function respond(url) {
    if (url.pathname.endsWith("/message")) return page([]);
    assertEquals(url.pathname, "/api/session");
    queries.push(Object.fromEntries(url.searchParams));
    return page(
      url.searchParams.get("parentID") === "null"
        ? [raw("ses_root")]
        : [raw("ses_root"), raw("ses_child", "ses_root")],
    );
  });
  try {
    const input = {
      workspace: { kind: "directory", path: "/repo" },
      query: "ses",
      limit: 1,
    };
    const first = await adapter.sessions.list(input, { signal });
    assertEquals(first.items.map((row) => row.id), [parent]);
    assert(first.cursor);
    assertObjectMatch(queries[0], { directory: "/repo", search: "ses" });
    const legacy = await core.listSessions({
      directory: "/repo",
      query: "ses",
      limit: 1,
    }, signal);
    assertEquals(first.cursor, legacy.older);
    assertEquals(queries.length, 1);
    const next = await adapter.sessions.list(
      { ...input, cursor: first.cursor },
      { signal },
    );
    assertEquals(next.items.map((row) => row.id), [child]);
    assertEquals(next.cursor, undefined);
    const mismatch = await assertRejects(() =>
      adapter.sessions.list({
        ...input,
        query: "different",
        cursor: first.cursor,
      }, { signal })
    );
    assertObjectMatch(mismatch as object, {
      outcome: "rejected",
      code: "native.rejected",
    });
    const roots = await core.listSessions({
      directory: "/repo",
      parentID: null,
      query: "ses",
      limit: 1,
    }, signal);
    assertEquals(roots.items.map((row) => row.id), [parent]);
    assertEquals(roots.older, null);
    assertEquals(roots.generation, legacy.generation);
    assertObjectMatch(queries.at(-1)!, {
      directory: "/repo",
      parentID: "null",
    });
  } finally {
    await close();
  }
});

Deno.test("V2 session children uses native parent scope and opaque continuations, failing if the cursor repeats", async function children() {
  const queries: Record<string, string>[] = [];
  let repeated = false;
  const { adapter, core, signal, close } = fixture(function respond(url) {
    assertEquals(url.pathname, "/api/session");
    queries.push(Object.fromEntries(url.searchParams));
    return url.searchParams.get("cursor")
      ? page([raw("ses_other", "ses_root")], repeated ? "opaque" : undefined)
      : page([raw("ses_child", "ses_root")], "opaque");
  });
  try {
    const result = await adapter.sessions.children({ id: parent }, { signal });
    assertEquals(
      result.items.map((row) => [row.id, row.parentID, row.workspace?.path]),
      [
        [child, parent, "/other-checkout"],
        ["opcv2-ses_other", parent, "/other-checkout"],
      ],
    );
    assertEquals(queries, [{
      parentID: "ses_root",
      limit: "200",
      order: "desc",
    }, { cursor: "opaque", limit: "200" }]);
    repeated = true;
    const resultError = await assertRejects(() =>
      adapter.sessions.children({ id: parent }, { signal })
    );
    assertObjectMatch(resultError as object, {
      outcome: "unavailable",
      code: "native.unavailable",
    });
    await assertRejects(
      () => core.listChildren(parent, signal),
      Error,
      "Child cursor did not advance",
    );
  } finally {
    await close();
  }
});

Deno.test("V2 hasFailureEvidence and projectV2Metadata preserve failures, completion withdrawal, work omission, and stale status", () => {
  assertEquals(hasFailureEvidence(undefined), false);
  assertEquals(hasFailureEvidence({ revision: 0, observations: [] }), false);
  assertEquals(hasFailureEvidence({ revision: 2, observations: [] }), true);
  assertEquals(
    hasFailureEvidence({
      revision: 0,
      observations: [{ id: "o", source: "event", message: "bad" }],
    }),
    true,
  );
  assertEquals(
    hasFailureEvidence({
      revision: 0,
      currentRequestID: "r1",
      observations: [],
    }),
    true,
  );

  const entry = {
    ...metadata({
      ...raw("ses_root"),
      outcome: "failed",
      time: { created: 1, busy: 2, idle: 5, updated: 50 },
    }),
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
      error: "Execution failed.",
    },
  };
  const previous = {
    ...metadata({
      ...raw("ses_root"),
      time: { created: 1, busy: 2, idle: 200, updated: 200 },
    }),
    status: "retry" as const,
    retry: { attempt: 3, message: "backoff", next: 500 },
    activityAuthority: "current" as const,
  };

  // Cold SessionErrors snapshot: no errorState, no cleared: ["failure"], preserves raw.outcome === "failed" error,
  // omits completion when includeEmptyCompletion is false, omits work when work is undefined.
  const cold = projectV2Metadata(entry, previous, {
    authority: "current",
    includeEmptyCompletion: false,
    errors: { revision: 0, observations: [] },
    errorMessage: sessionErrorMessage({ revision: 0, observations: [] }),
  });
  assertEquals(cold.timeUpdated, 200);
  assertEquals(cold.attention.errorState, undefined);
  assertEquals(cold.attention.error, "Execution failed.");
  assertEquals("completion" in (cold.activity ?? {}), false);
  assertEquals("work" in (cold.activity ?? {}), false);
  const coldFact = reportedSession(cold);
  assertEquals(coldFact.cleared, undefined);
  assertEquals(coldFact.activity?.withdrawn, undefined);

  // includeEmptyCompletion: true with undefined completion emits withdrawn: ["completion"].
  const withdrawn = projectV2Metadata(entry, previous, {
    authority: "stale",
    preserveStaleStatus: true,
    includeEmptyCompletion: true,
  });
  assertEquals(withdrawn.status, "retry");
  assertEquals(withdrawn.retry, previous.retry);
  assertEquals(reportedSession(withdrawn).activity?.withdrawn, ["completion"]);

  // Real cleared failure (revision > 0, observations: []) emits cleared: ["failure"] and removes error text.
  const clearedState = { revision: 4, observations: [] };
  const cleared = projectV2Metadata(entry, previous, {
    authority: "current",
    errors: clearedState,
    errorMessage: sessionErrorMessage(clearedState),
  });
  assertEquals(cleared.attention.error, undefined);
  assertEquals(reportedSession(cleared).cleared, ["failure"]);
});

test("V2 sessions.get hydrate uses control lane with zero message.list calls, enforces disconnect completion withdrawal, and handles active/error/race modes", async () => {
  const root = await tempDir("v2-hydrate-modes-");
  const lanes: string[] = [];
  let messageListCalls = 0;
  let activeResponse: "idle" | "busy" | "fail" = "idle";
  let holdActive = false;
  let activeStarted = Promise.withResolvers<void>();
  let releaseActive = Promise.withResolvers<void>();
  let holdLocation = false;
  let locationStarted = Promise.withResolvers<void>();
  let releaseLocation = Promise.withResolvers<void>();
  let sessionOutcome: string | undefined = "succeeded";
  let sessionIDOverride: string | undefined;
  let pushEvent!: (
    event: { type: string; data: Record<string, unknown> },
  ) => void;
  let closeStream!: () => void;

  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") {
        const failThisCall = holdActive && activeResponse === "fail";
        if (holdActive) {
          activeStarted.resolve();
          await releaseActive.promise;
        }
        if (failThisCall || activeResponse === "fail") {
          return new Response("down", { status: 503 });
        }
        return Response.json({
          data: activeResponse === "busy" ? { ses_root: { started: 20 } } : {},
        });
      }
      if (path === "/api/debug/location") {
        if (holdLocation) {
          locationStarted.resolve();
          await releaseLocation.promise;
        }
        return Response.json([{ directory: "/repo" }]);
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({ location: { directory: "/repo" }, data: [] });
      }
      if (path === "/api/project") return Response.json([]);
      if (path === "/api/session/ses_root") {
        return Response.json({
          data: {
            ...raw("ses_root"),
            id: sessionIDOverride ?? "ses_root",
            outcome: sessionOutcome,
            time: { created: 1, busy: 20, idle: 30, updated: 40 },
          },
        });
      }
      if (path.endsWith("/message")) {
        messageListCalls++;
        return page([]);
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              pushEvent = (event) => {
                controller.enqueue(
                  enc.encode(`data: ${JSON.stringify(event)}\n\n`),
                );
              };
              closeStream = () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              };
              pushEvent({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => closeStream(), {
                once: true,
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );

  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const admission: Admission = {
    acquire({ lane }) {
      lanes.push(lane);
      return Promise.resolve({ release() {} });
    },
  };
  const phases: string[] = [];
  const reported: SessionFact[] = [];
  const settings = cfg();
  const report: ReportPort = {
    open() {
      return { stream: "s1" as StreamID };
    },
    close() {},
    status() {},
    sessions(input) {
      if (input.upsert) reported.push(...input.upsert);
    },
    projects() {},
    transcript() {},
    requests() {},
  };
  const index = new IndexStore();
  const host = hostedFixture(
    registration,
    { serviceFile, harness: settings.harness, messages: settings.messages },
    { admission },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  const { signal } = new AbortController();
  try {
    await host.core.start({
      index,
      retainedSessions: [],
      connection() {},
      indexReset(rows) {
        index.resetMetadata(rows);
      },
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
      indexRemove(key) {
        index.remove(key);
      },
      content() {},
      invalidate() {},
      bootstrapComplete() {},
    });
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );

    // 1. Live hydrate (#activityCurrent === true): control lane, zero message.list, Mode 1 work.
    lanes.length = 0;
    const liveHydrate = (await host.native.sessions.get(
      { id: parent, purpose: "hydrate" },
      { signal },
    )).session;
    assertEquals(lanes, ["control"]);
    assertEquals(messageListCalls, 0);
    assertEquals(liveHydrate.activityAuthority, "current");
    assertEquals(liveHydrate.activity?.state, "idle");
    assertEquals(liveHydrate.activity?.work?.fresh, true);

    // Make session busy on live stream so #running has ses_root before disconnect.
    activeResponse = "busy";
    pushEvent({
      type: "session.execution.started",
      data: { sessionID: "ses_root" },
    });
    await waitFor(
      () => index.getMetadata(parent)?.status === "busy",
      Boolean,
    );

    // 2. Disconnect with pending reconnect resync held so #activityCurrent === false.
    holdLocation = true;
    locationStarted = Promise.withResolvers<void>();
    releaseLocation = Promise.withResolvers<void>();
    closeStream();
    await waitFor(
      () => index.getMetadata(parent)?.activityAuthority === "stale",
      Boolean,
    );
    await locationStarted.promise;

    // 2a. Pre-resync Mode 2 idle hydrate: uses api.session.active (idle) alone, NOT stale #running,
    // and pre-disconnect completion was withdrawn cleanly.
    activeResponse = "idle";
    lanes.length = 0;
    const mode2Idle = (await host.native.sessions.get(
      { id: parent, purpose: "hydrate" },
      { signal },
    )).session;
    assertEquals(lanes.every((l) => l === "control"), true);
    assertEquals(messageListCalls, 0);
    assertEquals(mode2Idle.activityAuthority, "current");
    assertEquals(mode2Idle.activity?.state, "idle");
    assertEquals(mode2Idle.activity?.work, {
      keys: [],
      fresh: false,
      shellsComplete: false,
      items: [],
    });
    assertEquals(mode2Idle.activity?.withdrawn, undefined);

    // 2b. Pre-resync Mode 2 busy hydrate: synthesizes activeRun work with activeStartedAt.
    activeResponse = "busy";
    const mode2Busy = (await host.native.sessions.get(
      { id: parent, purpose: "hydrate" },
      { signal },
    )).session;
    assertEquals(messageListCalls, 0);
    assertEquals(mode2Busy.activityAuthority, "current");
    assertEquals(mode2Busy.activity?.state, "busy");
    assertEquals(mode2Busy.activity?.work?.keys, ["execution:20"]);
    assertEquals(mode2Busy.activity?.work?.items?.[0]?.startedAt, 20);
    assertEquals(mode2Busy.activity?.work?.fresh, false);

    // 2c. Pre-resync Mode 3 on api.session.active error: preserves previous busy status & work,
    // emits no withdrawn completion, and does NOT inject idle-only "Execution failed." onto busy row.
    activeResponse = "fail";
    sessionOutcome = "failed";
    const mode3Error = (await host.native.sessions.get(
      { id: parent, purpose: "hydrate" },
      { signal },
    )).session;
    assertEquals(messageListCalls, 0);
    assertEquals(mode3Error.activityAuthority, "stale");
    assertEquals(mode3Error.activity?.state, "busy");
    assertEquals(mode3Error.error, undefined);
    assertEquals(mode3Error.activity?.work?.keys, ["execution:20"]);
    assertEquals(mode3Error.activity?.work?.fresh, false);
    assertEquals(mode3Error.activity?.withdrawn, undefined);

    // 2d. Race: #activityCurrent flips true DURING await api.session.active -> re-reads live state
    // (Mode 1, fresh: true) with zero TOCTOU mismatch.
    sessionOutcome = "succeeded";
    activeResponse = "fail";
    holdActive = true;
    activeStarted = Promise.withResolvers<void>();
    releaseActive = Promise.withResolvers<void>();
    const raceHydrate = host.native.sessions.get(
      { id: parent, purpose: "hydrate" },
      { signal },
    );
    await activeStarted.promise;
    // Allow resync to finish (using idle active response for resync).
    holdActive = false;
    activeResponse = "idle";
    releaseLocation.resolve();
    await waitFor(
      () => phases.filter((p) => p === "v2-generation-ready").length >= 2,
      Boolean,
    );
    const beforeRaceSettle = messageListCalls;
    // Now release the in-flight hydrate's api.session.active (which fails with 503):
    // catch branch sees this.#activityCurrent === true and returns current Mode 1!
    releaseActive.resolve();
    const settledRace = (await raceHydrate).session;
    assertEquals(settledRace.activityAuthority, "current");
    assertEquals(settledRace.activity?.work?.fresh, true);
    assertEquals(messageListCalls, beforeRaceSettle);

    // 3. Raw ID mismatch rejects cleanly.
    sessionIDOverride = "ses_wrong";
    await assertRejects(() =>
      host.native.sessions.get({ id: parent, purpose: "hydrate" }, { signal })
    );
    sessionIDOverride = undefined;
    void report;
    void reported;
  } finally {
    releaseActive.resolve();
    releaseLocation.resolve();
    await host.core.stop();
    await server.shutdown();
  }
});
