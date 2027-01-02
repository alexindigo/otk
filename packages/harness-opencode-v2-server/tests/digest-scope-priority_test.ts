// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { v2DigestBinding } from "../../../core/digest/providers.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

interface SeedSession {
  nativeID: string;
  directory: string;
  updated: number;
  title: string;
  messages: {
    id: string;
    seq: number;
    type: "user" | "assistant" | "idle";
    cost?: number;
  }[];
}

const zeroTokens = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

function createNativeDb(
  dbPath: string,
  sessions: readonly SeedSession[],
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      INSERT INTO project VALUES ('p', '/p');
      INSERT INTO project VALUES ('other', '/other');
      CREATE TABLE worktree(project_id TEXT, directory TEXT, strategy TEXT);
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        parent_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER,
        idle_outcome TEXT,
        title TEXT,
        path TEXT
      );
      CREATE TABLE session_message(
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );
      CREATE INDEX message_order ON session_message(session_id, seq);
      CREATE TABLE session_part(
        message_id TEXT,
        session_id TEXT,
        ordinal INTEGER,
        type TEXT,
        call_id TEXT,
        data TEXT
      );
      CREATE TABLE credential(id TEXT PRIMARY KEY, value TEXT);
    `);
    const insertSession = db.prepare(
      "INSERT INTO session_v2 VALUES (?,?,?,NULL,?,?,?,?,?,?, '')",
    );
    const insertMessage = db.prepare(
      "INSERT INTO session_message VALUES (?,?,?,?,?,?)",
    );
    for (const s of sessions) {
      const projectID = s.directory === "/other" ? "other" : "p";
      insertSession.run(
        s.nativeID,
        projectID,
        s.directory,
        10,
        s.updated,
        15,
        s.updated,
        "succeeded",
        s.title,
      );
      for (const m of s.messages) {
        insertMessage.run(
          m.id,
          s.nativeID,
          m.type,
          m.seq,
          m.seq,
          JSON.stringify({
            time: { created: m.seq, completed: m.seq + 1 },
            model: { providerID: "fixture", id: "m" },
            ...(m.type === "assistant"
              ? { cost: m.cost ?? 1, tokens: zeroTokens }
              : {}),
            ...(m.type === "idle" ? { outcome: "succeeded" } : {}),
          }),
        );
      }
    }
  } finally {
    db.close();
  }
}

async function startFixtureServer(
  root: string,
  sessions: readonly SeedSession[],
) {
  const byID = new Map(sessions.map((s) => [s.nativeID, s]));
  const httpSessionGets: string[] = [];
  const httpMessageLists: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/p" }, { directory: "/other" }]);
      }
      if (path === "/api/project") {
        return Response.json([
          {
            id: "p",
            canonical: "/p",
            name: "P",
            time: { created: 1, updated: 100, active: 100 },
            sandboxes: [],
          },
          {
            id: "other",
            canonical: "/other",
            name: "Other",
            time: { created: 1, updated: 100, active: 100 },
            sandboxes: [],
          },
        ]);
      }
      const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(path);
      if (msgMatch) {
        httpMessageLists.push(msgMatch[1]);
        return Response.json({ data: [], cursor: {} });
      }
      const sesMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (sesMatch) {
        const nativeID = sesMatch[1];
        httpSessionGets.push(nativeID);
        const s = byID.get(nativeID);
        if (!s) return new Response(null, { status: 404 });
        return Response.json({
          data: {
            id: s.nativeID,
            title: s.title,
            projectID: s.directory === "/other" ? "other" : "p",
            location: { directory: s.directory },
            time: {
              created: 10,
              updated: s.updated,
              busy: 15,
              idle: s.updated,
            },
            outcome: "succeeded",
            cost: 1,
            tokens: zeroTokens,
          },
        });
      }
      return Response.json({ data: [] });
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
  return { server, serviceFile, httpSessionGets, httpMessageLists };
}

function readScanRow(statePath: string, sessionID: string) {
  const db = new DatabaseSync(
    `${statePath}/readers/opencode-v2-server/digest.db`,
    { readOnly: true },
  );
  try {
    return db.prepare(
      "SELECT complete, exhausted, source FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(sessionID) as
      | { complete: number; exhausted: number; source: string | null }
      | undefined;
  } finally {
    db.close();
  }
}

function readDigestState(statePath: string, sessionID: string) {
  const db = new DatabaseSync(`${statePath}/digest.db`, { readOnly: true });
  try {
    return db.prepare(
      "SELECT state FROM digest_sessions WHERE id=?",
    ).get(sessionID) as { state: string } | undefined;
  } finally {
    db.close();
  }
}

function invalidateOnDisk(statePath: string, sessionIDs: readonly string[]) {
  const db = new DatabaseSync(
    `${statePath}/readers/opencode-v2-server/digest.db`,
  );
  try {
    const stmt = db.prepare(
      "UPDATE opcv2_transcript_scan SET complete=0, exhausted=0, source=NULL, after_seq=NULL, api_cursor=NULL, targeted=0, target_offset=0 WHERE session_id=?",
    );
    for (const id of sessionIDs) stmt.run(id);
  } finally {
    db.close();
  }
}

function makeBridge(
  serviceFile: string,
  dbPath: string,
  statePath: string,
  publish: (value: {
    sessionID: string;
    delta: {
      summary: { state: string };
      turns: { upsert: Record<string, unknown> };
    };
  }) => void,
  overrides?: { background?: boolean },
) {
  const settings = cfg();
  return new DigestBridge({
    ...v2DigestBinding({
      serviceFile,
      db: dbPath,
      requestms: settings.harness.requestms,
      attachments: settings.attachments,
    }),
    statePath,
    policy: {
      ...settings.digest,
      parallel: 1,
      cpu: 1,
      idlems: 0,
      background: overrides?.background ?? false,
    },
    publish,
    diagnostic(error) {
      throw error;
    },
  });
}

test("2.479 Case A: managed reader defers pre-ready scoped admission, drops navigated-away scope, and prioritizes active scoped session on reader.ready", async () => {
  const root = await tempDir("v2-scope-case-a-");
  const dbPath = `${root}/opencode.db`;
  const statePath = `${root}/state`;
  await Deno.mkdir(statePath, { recursive: true });
  const sessions: SeedSession[] = [
    {
      nativeID: "ses_ready",
      directory: "/p",
      updated: 200,
      title: "Ready",
      messages: [
        { id: "m_r1", seq: 1, type: "user" },
        { id: "m_r2", seq: 2, type: "assistant", cost: 1 },
        { id: "m_r3", seq: 3, type: "idle" },
      ],
    },
    {
      nativeID: "ses_pending",
      directory: "/p",
      updated: 10,
      title: "Pending Old",
      messages: [
        { id: "m_p1", seq: 1, type: "user" },
        { id: "m_p2", seq: 2, type: "assistant", cost: 2 },
        { id: "m_p3", seq: 3, type: "idle" },
      ],
    },
    {
      nativeID: "ses_abandoned",
      directory: "/p",
      updated: 800,
      title: "Abandoned Newer",
      messages: [
        { id: "m_a1", seq: 1, type: "user" },
        { id: "m_a2", seq: 2, type: "assistant", cost: 3 },
        { id: "m_a3", seq: 3, type: "idle" },
      ],
    },
    {
      nativeID: "ses_bg_newer",
      directory: "/p",
      updated: 950,
      title: "Background Newest",
      messages: [
        { id: "m_b1", seq: 1, type: "user" },
        { id: "m_b2", seq: 2, type: "assistant", cost: 4 },
        { id: "m_b3", seq: 3, type: "idle" },
      ],
    },
  ];
  createNativeDb(dbPath, sessions);
  const { server, serviceFile, httpSessionGets, httpMessageLists } =
    await startFixtureServer(root, sessions);

  const readyID = "opcv2-ses_ready";
  const pendingID = "opcv2-ses_pending";
  const abandonedID = "opcv2-ses_abandoned";
  const bgNewerID = "opcv2-ses_bg_newer";

  try {
    // 1. Seed retained digest state on disk by running a clean bootstrap pass.
    const seedBridge = makeBridge(serviceFile, dbPath, statePath, () => {}, {
      background: true,
    });
    try {
      await seedBridge.start();
      seedBridge.discoveryProject("/p", true);
      seedBridge.readerConnecting();
      seedBridge.readerStatus(true);
      await waitFor(
        () =>
          Promise.resolve(
            [readyID, pendingID, abandonedID, bgNewerID].every(
              (id) => readScanRow(statePath, id)?.complete === 1,
            ),
          ),
        Boolean,
        15000,
      );
    } finally {
      await seedBridge.stop();
    }

    // Mark pendingID, abandonedID, and bgNewerID incomplete on disk while keeping readyID clean.
    invalidateOnDisk(statePath, [pendingID, abandonedID, bgNewerID]);
    assertEquals(readScanRow(statePath, readyID)?.complete, 1);
    assertEquals(readScanRow(statePath, pendingID)?.complete, 0);
    assertEquals(readScanRow(statePath, abandonedID)?.complete, 0);
    assertEquals(readDigestState(statePath, readyID)?.state, "ready");

    // 2. Start a fresh managed-reader bridge BEFORE reader.ready.
    httpSessionGets.length = 0;
    httpMessageLists.length = 0;
    const published: { sessionID: string; state: string }[] = [];
    const bridge = makeBridge(serviceFile, dbPath, statePath, (pub) => {
      published.push({
        sessionID: pub.sessionID,
        state: pub.delta.summary.state,
      });
    });
    try {
      await bridge.start();
      // Scope readyID + abandonedID before reader.ready: zero native reads, readyID stays "ready".
      bridge.scope("viewer", {
        directory: "/p",
        sessions: [readyID, abandonedID],
      });
      // Synchronize with worker via a retained no-op hydrate so the scope message has been processed.
      await bridge.hydrate(
        ["opcv2-ses_sync_noop"],
        new AbortController().signal,
        true,
      );
      assertEquals(httpSessionGets.length, 0);
      assertEquals(httpMessageLists.length, 0);
      assertEquals(published.length, 0);
      assertEquals(readDigestState(statePath, readyID)?.state, "ready");

      // Navigate away from abandonedID to pendingID BEFORE reader.ready.
      bridge.scope("viewer", {
        directory: "/p",
        sessions: [pendingID],
      });

      // Now connect and report reader.ready (without enabling directory discovery yet
      // so only active scoped sessions can be admitted by drainScopedPending).
      bridge.readerConnecting();
      bridge.readerStatus(true);

      await waitFor(
        () =>
          Promise.resolve(
            published.some((p) =>
              p.sessionID === pendingID && p.state === "ready"
            ),
          ),
        Boolean,
        15000,
      );
      // Sync with worker to confirm abandonedID was NOT admitted after navigation away.
      await bridge.hydrate(
        ["opcv2-ses_sync_noop"],
        new AbortController().signal,
        true,
      );
      assertEquals(published[0]?.sessionID, pendingID);
      assertEquals(readScanRow(statePath, pendingID)?.complete, 1);
      assertEquals(
        published.some((p) => p.sessionID === abandonedID),
        false,
      );
      assertEquals(readScanRow(statePath, abandonedID)?.complete, 0);
      assertEquals(readScanRow(statePath, bgNewerID)?.complete, 0);

      // Now enable directory discovery alongside a newly invalidated pendingID (updated: 10)
      // so pendingID competes directly with newer bgNewerID (950) and abandonedID (800).
      invalidateOnDisk(statePath, [pendingID]);
      published.length = 0;
      bridge.scope("viewer", {
        directory: "/p",
        sessions: [pendingID],
      });
      bridge.discoveryProject("/p", true);
      await waitFor(
        () =>
          Promise.resolve(
            [pendingID, abandonedID, bgNewerID].every(
              (id) =>
                readScanRow(statePath, id)?.complete === 1 &&
                published.some((p) =>
                  p.sessionID === id && p.state === "ready"
                ),
            ),
          ),
        Boolean,
        15000,
      );
      assertEquals(published[0]?.sessionID, pendingID);
    } finally {
      await bridge.stop();
    }

    // 3. Verify releasing a pre-ready scoped session before reader.ready does NOT admit it when no viewers remain.
    invalidateOnDisk(statePath, [abandonedID]);
    const latePublished: string[] = [];
    const releaseBridge = makeBridge(serviceFile, dbPath, statePath, (pub) => {
      latePublished.push(pub.sessionID);
    });
    try {
      await releaseBridge.start();
      releaseBridge.scope("viewer", {
        directory: "/p",
        sessions: [abandonedID],
      });
      releaseBridge.release("viewer");
      releaseBridge.readerConnecting();
      releaseBridge.readerStatus(true);
      let initialComplete = false;
      const stopInitial = releaseBridge.observeReaderInitialComplete(() => {
        initialComplete = true;
      });
      try {
        await waitFor(() => Promise.resolve(initialComplete), Boolean, 15000);
      } finally {
        stopInitial();
      }
      // Sync with worker to ensure no deferred scoped admission ran for abandonedID.
      await releaseBridge.hydrate(
        ["opcv2-ses_sync_noop"],
        new AbortController().signal,
        true,
      );
      assertEquals(latePublished.includes(abandonedID), false);
      assertEquals(readScanRow(statePath, abandonedID)?.complete, 0);
    } finally {
      await releaseBridge.stop();
    }
  } finally {
    await server.shutdown();
  }
});

test("2.479 Case B & C: invalidated selected session runs ahead of newer same-directory peers; clean ready and unknown cold sessions do zero digest work", async () => {
  const root = await tempDir("v2-scope-case-bc-");
  const dbPath = `${root}/opencode.db`;
  const statePath = `${root}/state`;
  await Deno.mkdir(statePath, { recursive: true });
  const sessions: SeedSession[] = [
    {
      nativeID: "ses_selected",
      directory: "/p",
      updated: 10,
      title: "Selected Old",
      messages: [
        { id: "m_s1", seq: 1, type: "user" },
        { id: "m_s2", seq: 2, type: "assistant", cost: 1 },
        { id: "m_s3", seq: 3, type: "idle" },
      ],
    },
    {
      nativeID: "ses_dir_newer",
      directory: "/p",
      updated: 900,
      title: "Same Dir Newer",
      messages: [
        { id: "m_d1", seq: 1, type: "user" },
        { id: "m_d2", seq: 2, type: "assistant", cost: 1 },
        { id: "m_d3", seq: 3, type: "idle" },
      ],
    },
    {
      nativeID: "ses_other_newer",
      directory: "/other",
      updated: 950,
      title: "Other Dir Newest",
      messages: [
        { id: "m_o1", seq: 1, type: "user" },
        { id: "m_o2", seq: 2, type: "assistant", cost: 1 },
        { id: "m_o3", seq: 3, type: "idle" },
      ],
    },
  ];
  createNativeDb(dbPath, sessions);
  const { server, serviceFile, httpSessionGets, httpMessageLists } =
    await startFixtureServer(root, sessions);

  const selectedID = "opcv2-ses_selected";
  const dirNewerID = "opcv2-ses_dir_newer";
  const otherNewerID = "opcv2-ses_other_newer";
  const unknownColdID = "opcv2-ses_unknown_cold";

  const published: { sessionID: string; state: string; turns: string[] }[] = [];
  const bridge = makeBridge(
    serviceFile,
    dbPath,
    statePath,
    (pub) => {
      published.push({
        sessionID: pub.sessionID,
        state: pub.delta.summary.state,
        turns: Object.keys(pub.delta.turns.upsert),
      });
    },
    { background: true },
  );

  try {
    await bridge.start();
    bridge.discoveryProject("/p", true);
    bridge.discoveryProject("/other", true);
    bridge.scope("viewer", {
      directory: "/p",
      sessions: [selectedID],
    });
    bridge.readerConnecting();
    bridge.readerStatus(true);
    await waitFor(
      () =>
        Promise.resolve(
          [selectedID, dirNewerID, otherNewerID].every(
            (id) =>
              readScanRow(statePath, id)?.complete === 1 &&
              published.some((p) => p.sessionID === id && p.state === "ready"),
          ),
        ),
      Boolean,
      15000,
    );
    // Drain any final in-flight initial-bootstrap publications before checking Case C.
    await bridge.hydrate([unknownColdID], new AbortController().signal, true);

    // Case C: Scoping an already-ready current-connection session and an unknown cold session
    // triggers zero native reads, zero digest publications, and never hydrates the unknown key.
    published.length = 0;
    httpSessionGets.length = 0;
    httpMessageLists.length = 0;
    bridge.scope("viewer", {
      directory: "/p",
      sessions: [selectedID, unknownColdID],
    });
    // Round-trip through the worker on the unknown key; it must stay absent and emit zero publications.
    await bridge.hydrate([unknownColdID], new AbortController().signal, true);
    assertEquals(readDigestState(statePath, selectedID)?.state, "ready");
    assertEquals(published.length, 0);
    assertEquals(httpSessionGets.length, 0);
    assertEquals(httpMessageLists.length, 0);
    assertEquals(readDigestState(statePath, unknownColdID), undefined);

    // Case B: While selectedID is actively scoped, append new turns to all three sessions
    // and invalidate them together. selectedID (updated: 10) must run and publish FIRST
    // ahead of dirNewerID (updated: 900, same /p) and otherNewerID (updated: 950).
    bridge.scope("viewer", {
      directory: "/p",
      sessions: [selectedID],
    });
    const nativeWriter = new DatabaseSync(dbPath);
    try {
      const insertMsg = nativeWriter.prepare(
        "INSERT INTO session_message VALUES (?,?,?,?,?,?)",
      );
      for (
        const [nativeID, prefix] of [
          ["ses_selected", "s_new"],
          ["ses_dir_newer", "d_new"],
          ["ses_other_newer", "o_new"],
        ] as const
      ) {
        insertMsg.run(
          `${prefix}_u`,
          nativeID,
          "user",
          4,
          4,
          JSON.stringify({ time: { created: 4, completed: 5 } }),
        );
        insertMsg.run(
          `${prefix}_a`,
          nativeID,
          "assistant",
          5,
          5,
          JSON.stringify({
            time: { created: 5, completed: 6 },
            cost: 5,
            tokens: zeroTokens,
          }),
        );
        insertMsg.run(
          `${prefix}_i`,
          nativeID,
          "idle",
          6,
          6,
          JSON.stringify({
            time: { created: 6, completed: 7 },
            outcome: "succeeded",
          }),
        );
      }
    } finally {
      nativeWriter.close();
    }

    published.length = 0;
    bridge.observe(1, [
      {
        sessionID: otherNewerID,
        revision: 10,
        reason: "metadata",
      },
      {
        sessionID: dirNewerID,
        revision: 11,
        reason: "metadata",
      },
      {
        sessionID: selectedID,
        revision: 12,
        reason: "metadata",
      },
    ]);

    await waitFor(
      () =>
        Promise.resolve(
          published.some((p) =>
            p.sessionID === selectedID && p.turns.includes("s_new_u")
          ) &&
            published.some((p) =>
              p.sessionID === dirNewerID && p.turns.includes("d_new_u")
            ) &&
            published.some((p) =>
              p.sessionID === otherNewerID && p.turns.includes("o_new_u")
            ),
        ),
      Boolean,
      15000,
    );

    const selectedIdx = published.findIndex((p) =>
      p.sessionID === selectedID && p.turns.includes("s_new_u")
    );
    const dirIdx = published.findIndex((p) =>
      p.sessionID === dirNewerID && p.turns.includes("d_new_u")
    );
    const otherIdx = published.findIndex((p) =>
      p.sessionID === otherNewerID && p.turns.includes("o_new_u")
    );
    assert(
      selectedIdx >= 0 && selectedIdx < dirIdx && selectedIdx < otherIdx,
      `expected selected session to publish first, got order=${
        JSON.stringify(published.map((p) => p.sessionID))
      }`,
    );
  } finally {
    await bridge.stop();
    await server.shutdown();
  }
});
