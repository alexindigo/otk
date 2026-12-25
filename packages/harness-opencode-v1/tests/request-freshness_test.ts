// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type {
  ReportPort,
  RequestsReport,
  SessionID,
  SessionsReport,
  StreamID,
} from "@otk/contract";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { test } from "../../../tests/support/resources.ts";
import { OpencodeV1Adapter } from "../adapter.ts";
import { Client } from "../client.ts";
import { PendingQuestions } from "../pending-questions.ts";
import { type PendingPermission, permissions } from "../permissions.ts";
import type { Session } from "../types.ts";

function rawSession(id: string, directory: string): Session {
  return {
    id,
    directory,
    projectID: "project",
    title: id,
    time: { created: 1, updated: Date.now() },
  };
}

function createReportRecorder() {
  let seq = 0;
  const requests: RequestsReport[] = [];
  const sessions: SessionsReport[] = [];
  const statuses: Parameters<ReportPort["status"]>[0][] = [];
  const report: ReportPort = {
    open: () => ({ stream: `stream-${++seq}` as StreamID }),
    close() {},
    status: (input) => statuses.push(input),
    sessions: (input) => sessions.push(input),
    requests: (input) => requests.push(input),
    transcript() {},
    projects() {},
  };
  return { report, requests, sessions, statuses };
}

function sseResponse(
  init: RequestInit | undefined,
  onStart: (
    send: (type: string, properties: object, dir?: string) => void,
  ) => void,
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        const send = (type: string, properties: object, dir = "/hinted") => {
          controller.enqueue(
            encoder.encode(
              `data: ${
                JSON.stringify({
                  directory: dir,
                  payload: { type, properties },
                })
              }\n\n`,
            ),
          );
        };
        init?.signal?.addEventListener(
          "abort",
          () => {
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          },
          { once: true },
        );
        onStart(send);
      },
    }),
  );
}

test("permissions.contract.list forwards each record's stored fresh flag", async () => {
  const client = new Client(
    { ...cfg().harness, url: "http://native" },
    () => Promise.reject(new Error("Unexpected HTTP call")),
  );
  const stored: PendingPermission[] = [
    {
      directory: "/fresh",
      generation: 2,
      fresh: true,
      request: {
        id: "p-fresh",
        sessionID: "opcv1-s",
        kind: "shell",
        title: "Fresh",
        patterns: [],
        alwaysPatterns: [],
        time: 1,
        options: [],
        detail: { kind: "generic", summary: "Fresh" },
      },
    },
    {
      directory: "/stale",
      generation: 1,
      fresh: false,
      request: {
        id: "p-stale",
        sessionID: "opcv1-s",
        kind: "shell",
        title: "Stale",
        patterns: [],
        alwaysPatterns: [],
        time: 2,
        options: [],
        detail: { kind: "generic", summary: "Stale" },
      },
    },
  ];
  const port = permissions(
    client,
    {
      cached: () => undefined,
      validate: () => Promise.resolve([]),
      resolve: () => Promise.resolve("/fresh"),
    },
    () => undefined,
    () => stored,
  );
  const { items } = await port.contract.list!(
    { id: "opcv1-s" as SessionID },
    { signal: new AbortController().signal },
  );
  assertEquals(
    items.map((item) => [item.id, item.fresh]),
    [
      ["p-fresh", true],
      ["p-stale", false],
    ],
  );
});

Deno.test("PendingQuestions tracks fresh across upsert, uncertain, capture, and reset", () => {
  const pending = new PendingQuestions(8);
  const req = (id: string) => ({
    id,
    sessionID: "opcv1-s",
    questions: [],
  });
  pending.upsert(req("q1"), "/dir-a");
  pending.upsert(req("q2"), "/dir-b", false);
  assertEquals(pending.get("q1")?.fresh, true);
  assertEquals(pending.get("q2")?.fresh, false);

  pending.uncertain();
  assertEquals(pending.known("/dir-a"), false);
  assertEquals(pending.get("q1")?.fresh, false);
  assertEquals(pending.get("q2")?.fresh, false);

  const capture = pending.capture("/dir-a");
  pending.upsert(req("q3"), "/dir-a");
  assert(capture.commit([req("q1")]));
  assertEquals(pending.get("q1")?.fresh, true);
  assertEquals(pending.get("q3")?.fresh, true);

  pending.reset(
    [
      {
        request: req("q-known-fresh"),
        directory: "/dir-a",
        generation: 1,
        fresh: true,
      },
      {
        request: req("q-known-stale"),
        directory: "/dir-a",
        generation: 1,
        fresh: false,
      },
      {
        request: req("q-unknown-dir"),
        directory: "/dir-b",
        generation: 1,
        fresh: true,
      },
      { request: req("q-no-dir"), generation: 1, fresh: true },
    ],
    ["/dir-a"],
  );
  assertEquals(pending.get("q-known-fresh")?.fresh, true);
  assertEquals(pending.get("q-known-stale")?.fresh, false);
  assertEquals(pending.get("q-unknown-dir")?.fresh, false);
  assertEquals(pending.get("q-no-dir")?.fresh, false);
});

test("B3/A6: bootstrap with hints still queries pending directories and retains failed reads as fresh: false", async () => {
  const root = await fixture();
  const dbPath = join(root, "native.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE session(id TEXT, directory TEXT, time_updated INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, data TEXT)",
  );
  db.prepare("INSERT INTO session VALUES(?,?,?)").run(
    "hinted",
    "/hinted",
    Date.now(),
  );
  db.prepare("INSERT INTO message VALUES(?,?,?)").run(
    "m1",
    "hinted",
    JSON.stringify({ role: "assistant", time: {} }),
  );
  db.close();

  const settings = cfg();
  settings.harness.db = dbPath;
  const recorder = createReportRecorder();
  const seeds = [
    rawSession("hinted", "/hinted"),
    rawSession("perm-owner", "/pending-dir"),
    rawSession("q-owner", "/question-dir"),
    rawSession("retained", "/retained-dir"),
  ];
  let round = 0;
  let send!: (type: string, properties: object, dir?: string) => void;
  const roundReads: string[][] = [[], []];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const directory = url.searchParams.get("directory");
    if (url.pathname === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (url.pathname === "/experimental/session") {
      return Promise.resolve(Response.json(seeds));
    }
    if (url.pathname === "/session/status") {
      if (round > 0 && directory) {
        roundReads[round - 1]?.push(`status:${directory}`);
      }
      return Promise.resolve(Response.json({}));
    }
    if (url.pathname === "/permission") {
      if (round > 0 && directory) {
        roundReads[round - 1]?.push(`permission:${directory}`);
      }
      if (round === 2 && directory === "/pending-dir") {
        return Promise.resolve(new Response("boom", { status: 500 }));
      }
      return Promise.resolve(Response.json([]));
    }
    if (url.pathname === "/question") {
      if (round > 0 && directory) {
        roundReads[round - 1]?.push(`question:${directory}`);
      }
      if (directory === "/question-dir") {
        return Promise.resolve(
          Response.json([{
            id: "q-live",
            sessionID: "q-owner",
            questions: [],
          }]),
        );
      }
      return Promise.resolve(Response.json([]));
    }
    assertEquals(url.pathname, "/global/event");
    round = 1;
    return Promise.resolve(
      sseResponse(init, (emit) => {
        send = emit;
        emit("server.connected", {});
      }),
    );
  };

  const adapter = new OpencodeV1Adapter(
    { ...settings, report: recorder.report },
    fetcher,
  );
  try {
    await adapter.start(
      {
        environment: { id: "test", epoch: 1, facets: {} },
        settings: {},
        retainedSessions: ["opcv1-retained" as SessionID],
      },
      { signal: new AbortController().signal },
    );
    await waitFor(
      () => recorder.sessions.filter((packet) => packet.bootstrapped).length,
      (count) => count === 1,
    );
    assert(
      roundReads[0].includes("permission:/retained-dir"),
      `Expected retainedSessions directory to be queried with hints, got ${
        JSON.stringify(roundReads[0])
      }`,
    );

    send(
      "permission.asked",
      {
        id: "p-live",
        sessionID: "perm-owner",
        permission: "bash",
        patterns: ["ls"],
        always: [],
        metadata: {},
      },
      "/pending-dir",
    );
    send(
      "question.asked",
      {
        id: "q-live",
        sessionID: "q-owner",
        questions: [],
      },
      "/question-dir",
    );
    await waitFor(
      () =>
        recorder.requests.some((r) =>
          r.upsert?.some((item) => item.id === "q-live")
        ),
      Boolean,
    );

    recorder.sessions.length = 0;
    recorder.requests.length = 0;
    round = 2;
    send("server.instance.disposed", {});
    await waitFor(
      () => recorder.sessions.some((packet) => packet.bootstrapped),
      Boolean,
    );

    assert(
      roundReads[1].includes("permission:/pending-dir"),
      `Expected /pending-dir permission read with hints, got ${
        JSON.stringify(roundReads[1])
      }`,
    );
    assert(
      roundReads[1].includes("question:/question-dir"),
      `Expected /question-dir question read with hints, got ${
        JSON.stringify(roundReads[1])
      }`,
    );

    const permComplete = recorder.requests.find((r) =>
      r.session === "opcv1-perm-owner" && r.complete?.kind === "permission"
    );
    assertEquals(permComplete?.complete?.authority, "unknown");
    assertEquals(
      permComplete?.upsert?.find((item) => item.id === "p-live")?.fresh,
      false,
    );

    const listed = await adapter.permissions.list!(
      { id: "opcv1-perm-owner" as SessionID },
      { signal: new AbortController().signal },
    );
    assertEquals(
      listed.items.map((item) => [item.id, item.fresh]),
      [["p-live", false]],
    );

    const qComplete = recorder.requests.find((r) =>
      r.session === "opcv1-q-owner" && r.complete?.kind === "question"
    );
    assertEquals(qComplete?.complete?.authority, "current");
    assertEquals(
      qComplete?.upsert?.find((item) => item.id === "q-live")?.fresh,
      true,
    );

    const roundTwoFacts = recorder.sessions.flatMap((packet) =>
      packet.upsert ?? []
    );
    const staleIdle = roundTwoFacts.find((fact) =>
      fact.id === "opcv1-perm-owner"
    );
    const currentIdle = roundTwoFacts.find((fact) =>
      fact.id === "opcv1-q-owner"
    );
    assertEquals(staleIdle?.activityAuthority, "stale");
    assertEquals(staleIdle?.activity?.work?.fresh, false);
    assertEquals(currentIdle?.activityAuthority, "current");
    assertEquals(currentIdle?.activity?.work?.fresh, true);
  } finally {
    await adapter.stop();
  }
});

test("A2/B6: post-bootstrap session.created emits complete cuts for known and unknown directories, idle work.fresh matches authority, and delete emits one question.remove", async () => {
  const root = await fixture();
  const dbPath = join(root, "native.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE session(id TEXT, directory TEXT, time_updated INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, data TEXT)",
  );
  db.prepare("INSERT INTO session VALUES(?,?,?)").run(
    "known-root",
    "/known-dir",
    Date.now(),
  );
  db.prepare("INSERT INTO message VALUES(?,?,?)").run(
    "m1",
    "known-root",
    JSON.stringify({ role: "assistant", time: {} }),
  );
  db.close();

  const settings = cfg();
  settings.harness.db = dbPath;
  const recorder = createReportRecorder();
  const reads: string[] = [];
  const questionGate = Promise.withResolvers<void>();
  const questionStarted = Promise.withResolvers<void>();
  const permissionGate = Promise.withResolvers<void>();
  const permissionStarted = Promise.withResolvers<void>();
  let send!: (type: string, properties: object, dir?: string) => void;

  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const directory = url.searchParams.get("directory");
    if (url.pathname === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (url.pathname === "/experimental/session") {
      return Promise.resolve(
        Response.json([rawSession("known-root", "/known-dir")]),
      );
    }
    if (url.pathname === "/session/status") {
      return Promise.resolve(Response.json({}));
    }
    if (url.pathname === "/permission") {
      if (directory) reads.push(`permission:${directory}`);
      if (directory === "/partial-fail") {
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      if (directory === "/deleted-dir") {
        permissionStarted.resolve();
        return permissionGate.promise.then(() =>
          Response.json(["deleted-new", "kept-new"].map((sessionID) => ({
            id: `p-${sessionID}`,
            sessionID,
            permission: "bash",
            patterns: [],
            always: [],
            metadata: {},
          })))
        );
      }
      return Promise.resolve(Response.json([]));
    }
    if (url.pathname === "/question") {
      if (directory) reads.push(`question:${directory}`);
      if (directory === "/new-dir") {
        questionStarted.resolve();
        return questionGate.promise.then(() => Response.json([]));
      }
      if (directory === "/deleted-dir") {
        return Promise.resolve(
          Response.json(["deleted-new", "kept-new"].map((sessionID) => ({
            id: `q-${sessionID}`,
            sessionID,
            questions: [],
          }))),
        );
      }
      return Promise.resolve(Response.json([]));
    }
    assertEquals(url.pathname, "/global/event");
    return Promise.resolve(
      sseResponse(init, (emit) => {
        send = emit;
        emit("server.connected", {});
      }),
    );
  };

  const adapter = new OpencodeV1Adapter(
    { ...settings, report: recorder.report },
    fetcher,
  );
  try {
    await adapter.start(
      { environment: { id: "test", epoch: 1, facets: {} }, settings: {} },
      { signal: new AbortController().signal },
    );
    await waitFor(
      () => recorder.sessions.filter((packet) => packet.bootstrapped).length,
      (count) => count === 1,
    );

    // B6: Idle session with current authority reports work.fresh === true.
    const idleFact = recorder.sessions
      .flatMap((packet) => packet.upsert ?? [])
      .find((fact) => fact.id === "opcv1-known-root");
    assertEquals(idleFact?.activity?.state, "idle");
    assertEquals(idleFact?.activityAuthority, "current");
    assertEquals(idleFact?.activity?.work?.fresh, true);

    // A2 (known directory): immediate complete cuts without extra reads.
    reads.length = 0;
    recorder.requests.length = 0;
    send(
      "session.created",
      { info: rawSession("known-new", "/known-dir") },
      "/known-dir",
    );
    await waitFor(
      () =>
        recorder.requests.filter((r) =>
          r.session === "opcv1-known-new" && r.complete?.authority === "current"
        ).length,
      (count) => count === 2,
    );
    assertEquals(reads, []);
    assertEquals(
      recorder.requests
        .filter((r) => r.session === "opcv1-known-new" && r.complete)
        .map((r) => r.complete!.kind)
        .sort(),
      ["permission", "question"],
    );

    // A2 (unknown directory): bounded read + concurrent question.asked preserved in complete cut.
    recorder.requests.length = 0;
    send(
      "session.created",
      { info: rawSession("unknown-new", "/new-dir") },
      "/new-dir",
    );
    await questionStarted.promise;
    send(
      "question.asked",
      { id: "q-during-read", sessionID: "unknown-new", questions: [] },
      "/new-dir",
    );
    await waitFor(
      () =>
        recorder.requests.some((r) =>
          r.upsert?.some((item) => item.id === "q-during-read")
        ),
      Boolean,
    );
    questionGate.resolve();
    await waitFor(
      () =>
        recorder.requests.filter((r) =>
          r.session === "opcv1-unknown-new" &&
          r.complete?.authority === "current"
        ).length,
      (count) => count === 2,
    );
    const unknownQComplete = recorder.requests.find((r) =>
      r.session === "opcv1-unknown-new" && r.complete?.kind === "question"
    );
    assertEquals(unknownQComplete?.complete?.ids, ["q-during-read"]);
    assertEquals(
      reads.filter((r) => r.endsWith(":/new-dir")).sort(),
      ["permission:/new-dir", "question:/new-dir"],
    );

    // B6: deleting a session with a pending question emits exactly one question.remove.
    recorder.requests.length = 0;
    send(
      "session.deleted",
      { info: rawSession("unknown-new", "/new-dir") },
      "/new-dir",
    );
    await waitFor(
      () =>
        recorder.requests.some((r) =>
          r.session === "opcv1-unknown-new" &&
          r.remove?.includes("q-during-read")
        ),
      Boolean,
    );
    // Allow any trailing microtasks to settle before asserting count === 1.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const removals = recorder.requests.filter((r) =>
      r.session === "opcv1-unknown-new" &&
      r.remove?.includes("q-during-read")
    );
    assertEquals(removals.length, 1);

    // A2 (partial failure): only succeeded kind emits authority: "current".
    recorder.requests.length = 0;
    send(
      "session.created",
      { info: rawSession("partial-new", "/partial-fail") },
      "/partial-fail",
    );
    await waitFor(
      () =>
        recorder.requests.some((r) =>
          r.session === "opcv1-partial-new" &&
          r.complete?.kind === "question" &&
          r.complete.authority === "current"
        ),
      Boolean,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(
      recorder.requests.some((r) =>
        r.session === "opcv1-partial-new" &&
        r.complete?.kind === "permission" &&
        r.complete.authority === "current"
      ),
      false,
    );

    // A session deleted during the directory read keeps its requests retired.
    recorder.requests.length = 0;
    const deleted = { info: rawSession("deleted-new", "/deleted-dir") };
    send("session.created", deleted, "/deleted-dir");
    await permissionStarted.promise;
    send("session.deleted", deleted, "/deleted-dir");
    // A later event on the same ordered stream proves the deletion applied.
    send(
      "question.asked",
      { id: "q-after-delete", sessionID: "kept-new", questions: [] },
      "/deleted-dir",
    );
    const upserts = () =>
      recorder.requests.flatMap((r) => r.upsert ?? []).map(({ id }) => id);
    await waitFor(() => upserts().includes("q-after-delete"), Boolean);
    permissionGate.resolve();
    await waitFor(() => upserts().includes("q-kept-new"), Boolean);
    assertEquals(upserts().includes("p-kept-new"), true);
    assertEquals(
      upserts().filter((id) => id.endsWith("deleted-new")),
      [],
    );
  } finally {
    permissionGate.resolve();
    questionGate.resolve();
    await adapter.stop();
  }
});
