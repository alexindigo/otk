// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
} from "@std/assert";
import type { SessionID } from "@otk/contract";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { v2TerminalReader } from "../../../tests/support/v2-terminal-reader.ts";
import { V2Client, V2MissingSession } from "../client.ts";
import { registration } from "../registration.ts";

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
