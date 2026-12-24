// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { discoverV2 } from "../discovery.ts";
import { V2Client, V2MissingSession } from "../client.ts";
import { Messages } from "../messages.ts";
import { V2Shells } from "../shells.ts";
import {
  availableModelsFromCatalog,
  classifyImportResponse,
  classifyQuiescence,
  createSessionTransfer,
  exportNativeSession,
  importNativeSession,
  listDirectChildIDs,
  listNativeSessions,
  readAvailableModels,
  readSessionQuiescence,
  removeUnownedNativeSession,
  scanSessionMessages,
  type SessionTransferDeps,
} from "../transfer.ts";
import { FakeLlm } from "../../../tests/support/fake-llm.ts";
import { nativeKind } from "../../../tests/support/native.ts";
import {
  OpencodeV2Test,
  writeNativeFixtureDatabase,
} from "../../../tests/support/opencode-v2.ts";
import { resources, withResources } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

const service = {
  endpoint: { url: "http://127.0.0.1:4096" },
  version: "2.2.6",
  pid: 4096,
};

function makeSession(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    projectID: "proj_1",
    location: { directory: "/repo/a" },
    title: id,
    time: { created: 100, updated: 200, busy: 150, idle: 180 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

Deno.test("credential transfer skips duplicate primary keys on repeated imports and intersects schemas", async () => {
  const dir = await Deno.makeTempDir();
  const source = join(dir, "source.db");
  const target = join(dir, "target.db");
  const original = crypto.randomUUID();
  const carried = crypto.randomUUID();
  let reloads = 0;
  let refreshes = 0;
  const { client, close } = makeClient((url, init) => {
    assertEquals(url.pathname, "/api/location/reload");
    assertEquals(init?.method, "POST");
    using db = new DatabaseSync(target, { readOnly: true });
    assert(
      db.prepare("SELECT 1 FROM credential WHERE id = ? AND value = ?")
        .get("fresh", carried),
    );
    assert(
      db.prepare("SELECT 1 FROM credential WHERE id = ? AND value = ?")
        .get("existing", original),
    );
    reloads++;
    return new Response(null, { status: 204 });
  });
  try {
    {
      using db = new DatabaseSync(source);
      db.exec(`
        CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT, legacy INTEGER);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
        INSERT INTO session_v2 VALUES ('source-session');
      `);
      const insert = db.prepare("INSERT INTO credential VALUES (?, ?, 7)");
      insert.run("existing", carried);
      insert.run("fresh", carried);
    }
    {
      using db = new DatabaseSync(target);
      db.exec(`
        CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT, current INTEGER DEFAULT 19);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
        CREATE TABLE env_secret (id TEXT PRIMARY KEY, value TEXT);
      `);
      db.prepare("INSERT INTO credential (id, value) VALUES (?, ?)")
        .run("existing", original);
    }
    const sourceTransfer = createSessionTransfer({
      client: () => client,
      credentials: {
        root: dir,
        database: source,
        write: writeNativeFixtureDatabase,
        changed() {},
      },
    });
    const targetTransfer = createSessionTransfer({
      client: () => client,
      credentials: {
        root: dir,
        database: target,
        write: writeNativeFixtureDatabase,
        changed: () => refreshes++,
      },
    });
    const { payload } = await sourceTransfer.exportCredentials!({});
    assert(payload !== undefined);
    await targetTransfer.importCredentials!({ payload });
    await targetTransfer.importCredentials!({ payload });
    using db = new DatabaseSync(target, { readOnly: true });
    assertEquals(
      db.prepare("SELECT count(*) AS count FROM credential").get()?.count,
      2,
    );
    assert(
      db.prepare("SELECT 1 FROM credential WHERE id = ? AND value = ?")
        .get("existing", original),
    );
    assert(
      db.prepare("SELECT 1 FROM credential WHERE id = ? AND current = 19")
        .get("fresh"),
    );
    assertEquals(
      db.prepare("SELECT count(*) AS count FROM session_v2").get()?.count,
      0,
    );
    assertEquals(
      db.prepare("SELECT count(*) AS count FROM env_secret").get()?.count,
      0,
    );
    assertEquals(reloads, 2);
    assertEquals(refreshes, 2);
  } finally {
    await close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("credential transfer rejects a missing required target column and rolls back earlier rows", async () => {
  const dir = await Deno.makeTempDir();
  const source = join(dir, "source.db");
  const target = join(dir, "target.db");
  let reloads = 0;
  let refreshes = 0;
  const { client, close } = makeClient(() => {
    reloads++;
    return new Response(null, { status: 204 });
  });
  try {
    {
      using db = new DatabaseSync(source);
      db.exec(`
        CREATE TABLE credential (id TEXT PRIMARY KEY);
        INSERT INTO credential VALUES ('fresh');
        CREATE TABLE account (id TEXT PRIMARY KEY);
        INSERT INTO account VALUES ('source-account');
      `);
    }
    {
      using db = new DatabaseSync(target);
      db.exec(`
        CREATE TABLE credential (id TEXT PRIMARY KEY);
        CREATE TABLE account (id TEXT PRIMARY KEY, required_value TEXT NOT NULL);
      `);
    }
    const sourceTransfer = createSessionTransfer({
      client: () => client,
      credentials: {
        root: dir,
        database: source,
        write: writeNativeFixtureDatabase,
        changed() {},
      },
    });
    const targetTransfer = createSessionTransfer({
      client: () => client,
      credentials: {
        root: dir,
        database: target,
        write: writeNativeFixtureDatabase,
        changed: () => refreshes++,
      },
    });
    const { payload } = await sourceTransfer.exportCredentials!({});
    assert(payload !== undefined);
    await assertRejects(
      () => targetTransfer.importCredentials!({ payload }),
      Error,
      "Could not import provider credentials",
    );
    assertEquals(
      (await targetTransfer.exportCredentials!({})).payload,
      undefined,
    );
    assertEquals(reloads, 0);
    assertEquals(refreshes, 0);
  } finally {
    await close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("credential transfer rolls back and reports a redacted error when an auth row fails", async () => {
  const dir = await Deno.makeTempDir();
  const target = join(dir, "target.db");
  const fixtureValue = crypto.randomUUID();
  try {
    using db = new DatabaseSync(target);
    db.exec(`
      CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE account (id TEXT PRIMARY KEY);
      CREATE TABLE account_state (
        id INTEGER PRIMARY KEY, active_account_id TEXT REFERENCES account(id)
      );
    `);
    const targetTransfer = createSessionTransfer({
      client: () => {
        throw new Error("Unexpected native refresh on a rolled back import");
      },
      credentials: {
        root: dir,
        database: target,
        write: writeNativeFixtureDatabase,
        changed() {},
      },
    });
    const error = await assertRejects(() =>
      targetTransfer.importCredentials!({
        payload: {
          version: 1,
          tables: {
            credential: {
              columns: ["id", "value"],
              rows: [["fresh", fixtureValue]],
            },
            account_state: {
              columns: ["id", "active_account_id"],
              rows: [[1, fixtureValue]],
            },
          },
        },
      })
    );
    assert(error instanceof Error && !error.message.includes(fixtureValue));
    assertEquals(error.message, "Could not import provider credentials");
    const empty = await targetTransfer.exportCredentials!({});
    assert(empty.payload === undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("credential export refuses a database reached through a linked profile directory", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const profile = join(dir, "profile");
    const other = join(dir, "other");
    await Deno.mkdir(profile);
    await Deno.mkdir(other);
    new DatabaseSync(join(other, "db")).close();
    await Deno.symlink(other, join(profile, "linked"));
    const transfer = createSessionTransfer({
      client: () => {
        throw new Error("Credential export should not call the native server");
      },
      credentials: {
        root: profile,
        database: join(profile, "linked/db"),
        write: writeNativeFixtureDatabase,
        changed() {},
      },
    });
    await assertRejects(
      () => transfer.exportCredentials!({}),
      Error,
      "Could not open the source provider credential database",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

function makeClient(
  handler: (
    url: URL,
    init: RequestInit | undefined,
  ) => Response | Promise<Response>,
  options: {
    requestms?: number;
    admission?: V2Client["admission"];
  } = {},
) {
  const owner = new AbortController();
  const client = new V2Client(
    service,
    options.requestms ?? 2_000,
    owner.signal,
    (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return Promise.resolve(handler(url, init));
    },
    options.admission,
  );
  return {
    client,
    close: async () => {
      owner.abort();
      await client.join();
    },
  };
}

Deno.test("listNativeSessions paginates in asc order and deduplicates across directories and pages", async () => {
  const queries: Record<string, string>[] = [];
  const { client, close } = makeClient((url) => {
    assertEquals(url.pathname, "/api/session");
    queries.push(Object.fromEntries(url.searchParams));
    if (!url.searchParams.has("cursor")) {
      return Response.json({
        data: [
          makeSession("ses_1", { location: { directory: "/repo/a" } }),
          makeSession("ses_2", {
            parentID: "ses_1",
            location: { directory: "/repo/b" },
            time: { created: 101, updated: 201, archived: 205 },
          }),
        ],
        cursor: { next: "cur_2" },
      });
    }
    return Response.json({
      data: [
        makeSession("ses_2", {
          parentID: "ses_1",
          location: { directory: "/repo/b" },
          title: "Updated title",
          time: { created: 101, updated: 210, archived: 205 },
        }),
        makeSession("ses_3", {
          location: { directory: "/repo/c" },
          time: { created: 102, updated: 202 },
        }),
      ],
      cursor: {},
    });
  });
  try {
    const result = await listNativeSessions(client);
    assertEquals(queries, [
      { limit: "200", order: "asc" },
      { cursor: "cur_2", limit: "200" },
    ]);
    assertEquals(result.items.map((row) => row.id), [
      "opcv2-ses_1",
      "opcv2-ses_2",
      "opcv2-ses_3",
    ]);
    assertEquals(result.items[1], {
      id: "opcv2-ses_2",
      parentID: "opcv2-ses_1",
      directory: "/repo/b",
      title: "Updated title",
      timeCreated: 101,
      timeUpdated: 210,
      archived: true,
    });
  } finally {
    await close();
  }
});

Deno.test("listNativeSessions orders creation times and puts tied ancestors before their descendants", async () => {
  const { client, close } = makeClient(() =>
    Response.json({
      data: [
        makeSession("ses_later", { time: { created: 101, updated: 201 } }),
        makeSession("ses_b", { parentID: "ses_y" }),
        makeSession("ses_y", { parentID: "ses_a" }),
        makeSession("ses_earlier", { time: { created: 99, updated: 199 } }),
        makeSession("ses_a"),
        makeSession("ses_z"),
      ],
      cursor: {},
    })
  );
  try {
    const result = await listNativeSessions(client);
    assertEquals(result.items.map((item) => item.id), [
      "opcv2-ses_earlier",
      "opcv2-ses_z",
      "opcv2-ses_a",
      "opcv2-ses_y",
      "opcv2-ses_b",
      "opcv2-ses_later",
    ]);
  } finally {
    await close();
  }
});

Deno.test("listDirectChildIDs returns deterministic sorted OTK IDs across pages", async () => {
  const { client, close } = makeClient((url) => {
    if (!url.searchParams.has("cursor")) {
      assertEquals(url.searchParams.get("parentID"), "ses_root");
      assertEquals(url.searchParams.get("order"), "asc");
      return Response.json({
        data: [makeSession("ses_z", { parentID: "ses_root" })],
        cursor: { next: "c2" },
      });
    }
    return Response.json({
      data: [
        makeSession("ses_a", { parentID: "ses_root" }),
        makeSession("ses_z", { parentID: "ses_root" }),
      ],
      cursor: {},
    });
  });
  try {
    assertEquals(await listDirectChildIDs(client, "ses_root"), [
      "opcv2-ses_a",
      "opcv2-ses_z",
    ]);
  } finally {
    await close();
  }
});

Deno.test("scanSessionMessages paginates asc and detects unsettled assistant, shell and compaction messages", async () => {
  const { client, close } = makeClient((url) => {
    assertEquals(url.pathname, "/api/session/ses_1/message");
    if (!url.searchParams.has("cursor")) {
      assertEquals(url.searchParams.get("order"), "asc");
      return Response.json({
        data: [
          { id: "msg_1", type: "user", text: "hi", time: { created: 10 } },
          {
            id: "msg_2",
            type: "assistant",
            agent: "build",
            model: { providerID: "openai", id: "gpt" },
            content: [],
            time: { created: 11 },
          },
        ],
        cursor: { next: "m2" },
      });
    }
    return Response.json({
      data: [
        {
          id: "msg_3",
          type: "shell",
          shellID: "sh_1",
          command: "sleep 1",
          status: "running",
          time: { created: 12 },
        },
        {
          id: "msg_4",
          type: "compaction",
          status: "running",
          reason: "auto",
          summary: "",
          time: { created: 13 },
        },
      ],
      cursor: {},
    });
  });
  try {
    const scan = await scanSessionMessages(client, "ses_1");
    assertEquals(scan, {
      messageCount: 4,
      lastMessageID: "msg_4",
      unsettledAssistant: true,
      runningShellIDs: ["sh_1"],
      runningCompaction: true,
    });
  } finally {
    await close();
  }
});

Deno.test("classifyQuiescence distinguishes idle, transiently busy and permanently blocked states", () => {
  const base = {
    isActive: false,
    busyClock: false,
    stagedRevert: false,
    unsettledAssistant: false,
    runningCompaction: false,
    runningShellMessageCount: 0,
    liveShellCount: 0,
    activeInboxCount: 0,
    parkedInboxCount: 0,
    runningLiveJobCount: 0,
    unconsumedJobCount: 0,
    activeScheduleCount: 0,
  };
  assertEquals(classifyQuiescence(base), { idle: true, blocked: false });
  assertEquals(
    classifyQuiescence({ ...base, isActive: true, unsettledAssistant: true })
      .blocked,
    false,
  );
  assertEquals(
    classifyQuiescence({ ...base, isActive: true }).idle,
    false,
  );
  assertEquals(
    classifyQuiescence({ ...base, unsettledAssistant: true }),
    {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled assistant turn",
    },
  );
  assertEquals(
    classifyQuiescence({ ...base, runningCompaction: true }),
    {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled compaction",
    },
  );
  assertEquals(
    classifyQuiescence({ ...base, busyClock: true }),
    {
      idle: false,
      blocked: false,
      reason: "Session execution is running",
    },
  );
  assertEquals(
    classifyQuiescence({
      ...base,
      liveShellCount: 1,
      runningShellMessageCount: 1,
    }),
    {
      idle: false,
      blocked: false,
      reason: "Session has a running shell command",
    },
  );
  assertEquals(
    classifyQuiescence({ ...base, runningShellMessageCount: 1 }),
    {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled shell command",
    },
  );
  assertEquals(
    classifyQuiescence({ ...base, activeInboxCount: 1 }).blocked,
    false,
  );
  assertEquals(
    classifyQuiescence({ ...base, parkedInboxCount: 1 }).blocked,
    true,
  );
  assertEquals(
    classifyQuiescence({ ...base, runningLiveJobCount: 1 }).blocked,
    false,
  );
  assertEquals(
    classifyQuiescence({ ...base, unconsumedJobCount: 1 }).blocked,
    true,
  );
  assertEquals(
    classifyQuiescence({ ...base, stagedRevert: true }).blocked,
    true,
  );
  assertEquals(
    classifyQuiescence({ ...base, activeScheduleCount: 1 }).blocked,
    true,
  );
});

Deno.test("readSessionQuiescence checks active, clocks, revert, messages, inbox, jobs, schedules and nativeApplied", async () => {
  let deletedDirectory = false;
  const selectionReads: [string, string | null][] = [];
  let state: {
    active: Record<string, unknown>;
    session: Record<string, unknown>;
    messages: unknown[];
    children: unknown[];
    inbox: unknown[];
    jobs: unknown[];
    schedules: "forbidden" | unknown[];
    shells: unknown[];
    agents: unknown[];
    defaultModel: unknown;
  } = {
    active: {},
    session: makeSession("ses_1", { agent: "planner" }),
    messages: [
      { id: "msg_1", type: "user", text: "go", time: { created: 10 } },
      {
        id: "msg_2",
        type: "assistant",
        agent: "planner",
        model: { providerID: "openai", id: "gpt-5" },
        content: [],
        time: { created: 11, completed: 12 },
      },
    ],
    children: [makeSession("ses_child_b"), makeSession("ses_child_a")],
    inbox: [],
    jobs: [],
    schedules: "forbidden",
    shells: [],
    agents: [{
      id: "planner",
      name: "Planner",
      mode: "primary",
      hidden: false,
      model: { providerID: "openai", id: "gpt-5", variant: "high" },
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    }],
    defaultModel: { providerID: "anthropic", id: "claude-default" },
  };
  const { client, close } = makeClient((url) => {
    if (url.pathname === "/api/session/active") {
      return Response.json({ data: state.active });
    }
    if (url.pathname === "/api/session/ses_1") {
      return Response.json({ data: state.session });
    }
    if (url.pathname === "/api/session/ses_1/message") {
      return Response.json({ data: state.messages, cursor: {} });
    }
    if (url.pathname === "/api/session") {
      return Response.json({ data: state.children, cursor: {} });
    }
    if (url.pathname === "/api/session/ses_1/inbox") {
      return Response.json({ data: state.inbox });
    }
    if (url.pathname === "/api/experimental/job") {
      return Response.json({ data: state.jobs });
    }
    if (
      url.pathname === "/api/experimental/automation" ||
      url.pathname === "/api/experimental/schedule"
    ) {
      if (state.schedules === "forbidden") {
        return Response.json(
          { _tag: "ForbiddenError", message: "Schedules disabled" },
          { status: 403 },
        );
      }
      return Response.json({ data: state.schedules });
    }
    if (url.pathname === "/api/shell") {
      return Response.json({ data: state.shells });
    }
    if (
      deletedDirectory &&
      ["/api/agent", "/api/model/default"].includes(url.pathname)
    ) {
      const directory = url.searchParams.get("location[directory]");
      selectionReads.push([url.pathname, directory]);
      if (directory !== null) {
        return Response.json({
          _tag: "LocationNotFoundError",
          message: `Location not found: ${directory}`,
        }, { status: 404 });
      }
    }
    if (url.pathname === "/api/agent") {
      return Response.json({
        location: { directory: "/repo/a" },
        data: state.agents,
      });
    }
    if (url.pathname === "/api/model/default") {
      return Response.json({
        location: { directory: "/repo/a" },
        data: state.defaultModel,
      });
    }
    return new Response(null, { status: 404 });
  });
  const deps: SessionTransferDeps = {
    client: () => client,
    shells: () => new V2Shells(),
  };
  try {
    // Quiet with agent-configured effective selection and 403 schedule.list mapped to no schedules
    const quiet = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(quiet, {
      idle: true,
      blocked: false,
      directory: "/repo/a",
      effectiveSelection: {
        agent: "planner",
        model: { provider: "openai", model: "gpt-5" },
        variant: "high",
      },
      witness: {
        messageCount: 2,
        lastMessageID: "msg_2",
        timeUpdated: 200,
        childIDs: ["opcv2-ses_child_a", "opcv2-ses_child_b"],
      },
    });

    // A session with neither model nor agent runs native's default agent,
    // the first selectable one, with that agent's configured model (2.345).
    state = { ...state, session: makeSession("ses_1") };
    const defaulted = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(defaulted.effectiveSelection, {
      model: { provider: "openai", model: "gpt-5" },
      variant: "high",
    });

    // Location default model fallback when no agent configures a model
    const configuredAgents = state.agents;
    state = {
      ...state,
      agents: [{ ...(configuredAgents[0] as object), model: undefined }],
    };
    const located = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(located.effectiveSelection, {
      model: { provider: "anthropic", model: "claude-default" },
    });

    deletedDirectory = true;
    const historical = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(historical, located);
    assertEquals(selectionReads, [
      ["/api/agent", "/repo/a"],
      ["/api/agent", null],
      ["/api/model/default", "/repo/a"],
      ["/api/model/default", null],
    ]);
    deletedDirectory = false;
    state = { ...state, agents: configuredAgents };

    // Active in session.active() -> busy (not blocked)
    state = { ...state, active: { ses_1: { startedAt: 10 } } };
    const activeRes = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(activeRes.idle, false);
    assertEquals(activeRes.blocked, false);

    // Busy/idle clock check -> busy (not blocked)
    state = {
      ...state,
      active: {},
      session: makeSession("ses_1", {
        time: { created: 100, updated: 200, busy: 300, idle: 250 },
      }),
    };
    const busyClockRes = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(busyClockRes.idle, false);
    assertEquals(busyClockRes.blocked, false);

    // Permanently unsettled assistant turn while not active -> blocked
    state = {
      ...state,
      session: makeSession("ses_1"),
      messages: [{
        id: "msg_crash",
        type: "assistant",
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
        content: [],
        time: { created: 11 },
      }],
    };
    const crashed = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(crashed.idle, false);
    assertEquals(crashed.blocked, true);

    // Staged revert -> blocked
    state = {
      ...state,
      messages: [],
      session: makeSession("ses_1", { revert: { messageID: "msg_1" } }),
    };
    const reverted = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(reverted.idle, false);
    assertEquals(reverted.blocked, true);

    // Active schedule -> blocked; done schedule -> idle
    state = {
      ...state,
      session: makeSession("ses_1"),
      schedules: [{ id: "sch_1", status: "active" }],
    };
    assertEquals(
      (await readSessionQuiescence(deps, { sessionID: "opcv2-ses_1" })).blocked,
      true,
    );
    state = { ...state, schedules: [{ id: "sch_1", status: "done" }] };
    assertEquals(
      (await readSessionQuiescence(deps, { sessionID: "opcv2-ses_1" })).idle,
      true,
    );

    // Unconsumed job -> blocked; live running subagent job -> busy (not blocked)
    state = {
      ...state,
      schedules: [],
      jobs: [{
        kind: "subagent",
        id: "job_1",
        sessionID: "ses_1",
        status: "completed",
        childSessionID: "ses_child_a",
        agent: "explore",
        description: "done",
        time: { created: 1 },
      }],
    };
    assertEquals(
      (await readSessionQuiescence(deps, { sessionID: "opcv2-ses_1" })).blocked,
      true,
    );
    state = {
      ...state,
      active: { ses_child_a: { startedAt: 10 } },
      jobs: [{
        kind: "subagent",
        id: "job_1",
        sessionID: "ses_1",
        status: "running",
        childSessionID: "ses_child_a",
        agent: "explore",
        description: "working",
        time: { created: 1 },
      }],
    };
    const liveJob = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(liveJob.idle, false);
    assertEquals(liveJob.blocked, false);

    // Native inbox: user item -> busy; parked shell result -> blocked
    state = {
      ...state,
      active: {},
      jobs: [],
      inbox: [{ id: "inb_1", type: "user", delivery: "queue", payload: {} }],
    };
    const queuedInbox = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(queuedInbox.idle, false);
    assertEquals(queuedInbox.blocked, false);
    state = {
      ...state,
      inbox: [{
        id: "inb_2",
        type: "synthetic",
        delivery: "queue",
        payload: { metadata: { source: "shell", shellID: "sh_done" } },
      }],
    };
    const parkedInbox = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(parkedInbox.idle, false);
    assertEquals(parkedInbox.blocked, true);

    // Running shell message: live shell -> busy; dead shell -> blocked
    state = {
      ...state,
      inbox: [],
      messages: [{
        id: "msg_sh",
        type: "shell",
        shellID: "sh_live",
        command: "sleep 5",
        status: "running",
        time: { created: 20 },
      }],
      shells: [{
        id: "sh_live",
        status: "running",
        command: "sleep 5",
        cwd: "/repo/a",
        shell: "sh",
        file: "/tmp/sh",
        metadata: { sessionID: "ses_1" },
        time: { started: 20 },
      }],
    };
    const liveShell = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(liveShell.idle, false);
    assertEquals(liveShell.blocked, false);
    state = { ...state, shells: [] };
    const deadShell = await readSessionQuiescence(deps, {
      sessionID: "opcv2-ses_1",
    });
    assertEquals(deadShell.idle, false);
    assertEquals(deadShell.blocked, true);
  } finally {
    await close();
  }
});

Deno.test("readSessionQuiescence treats unsupported inbox route as blocked in both reader and direct paths", async () => {
  for (const status of [404, 405, 501]) {
    const { client, close } = makeClient((url) => {
      if (url.pathname === "/api/session/active") {
        return Response.json({ data: {} });
      }
      if (url.pathname === "/api/session/ses_1") {
        return Response.json({ data: makeSession("ses_1") });
      }
      if (url.pathname === "/api/session/ses_1/message") {
        return Response.json({ data: [], cursor: {} });
      }
      if (url.pathname === "/api/session") {
        return Response.json({ data: [], cursor: {} });
      }
      if (url.pathname === "/api/session/ses_1/inbox") {
        return new Response("Not Found", { status });
      }
      if (url.pathname === "/api/experimental/job") {
        return Response.json({ data: [] });
      }
      if (
        url.pathname === "/api/experimental/automation" ||
        url.pathname === "/api/experimental/schedule"
      ) {
        return Response.json({ data: [] });
      }
      if (url.pathname === "/api/agent") {
        return Response.json({
          location: { directory: "/repo/a" },
          data: [],
        });
      }
      if (url.pathname === "/api/model/default") {
        return Response.json({
          location: { directory: "/repo/a" },
          data: { providerID: "openai", modelID: "gpt-6.1-sol" },
        });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const directResult = await readSessionQuiescence(
        { client: () => client },
        {
          sessionID: "opcv2-ses_1",
        },
      );
      assertEquals(directResult.idle, false);
      assertEquals(directResult.blocked, true);

      const reader = new Messages(() => client);
      const readerResult = await readSessionQuiescence({
        client: () => client,
        messages: () => reader,
      }, { sessionID: "opcv2-ses_1" });
      assertEquals(readerResult.idle, false);
      assertEquals(readerResult.blocked, true);
    } finally {
      await close();
    }
  }
});

Deno.test("availableModelsFromCatalog and readAvailableModels exclude disabled providers and use catalogs.readAgentModels", async () => {
  const catalog = {
    providers: [
      {
        id: "openai",
        availability: "enabled" as const,
        models: [
          { id: "gpt-6.1", variants: ["low", "high"] },
        ],
      },
      {
        id: "disabled-provider",
        availability: "disabled" as const,
        models: [
          { id: "secret-model", variants: [] },
        ],
      },
      {
        id: "local",
        availability: "automatic" as const,
        models: [
          { id: "qwen", variants: [] },
        ],
      },
    ],
  };
  assertEquals(availableModelsFromCatalog(catalog), [
    { provider: "openai", model: "gpt-6.1", variants: ["low", "high"] },
    { provider: "local", model: "qwen", variants: [] },
  ]);

  let requestedDir = "";
  const { client, close } = makeClient(() =>
    new Response(null, { status: 500 })
  );
  try {
    const result = await readAvailableModels(
      {
        client: () => client,
        catalogs: () => ({
          readAgentModels: (directory: string) => {
            requestedDir = directory;
            return Promise.resolve({ agents: [], catalog });
          },
        } as unknown as ReturnType<
          NonNullable<SessionTransferDeps["catalogs"]>
        >),
      },
      { directory: "/repo/a" },
    );
    assertEquals(requestedDir, "/repo/a");
    assertEquals(result.items, [
      { provider: "openai", model: "gpt-6.1", variants: ["low", "high"] },
      { provider: "local", model: "qwen", variants: [] },
    ]);
  } finally {
    await close();
  }
});

Deno.test("exportNativeSession runs on background lane with explicit long timeout outliving requestms", async () => {
  const lanes: string[] = [];
  let sanitizeParam: string | null = null;
  const { client, close } = makeClient(
    async (url) => {
      if (url.pathname === "/api/experimental/session/ses_big/export") {
        sanitizeParam = url.searchParams.get("sanitize");
        // Exceed client.requestms (40ms) to prove export uses its explicit long budget.
        await new Promise((resolve) => setTimeout(resolve, 90));
        return Response.json({
          data: {
            info: makeSession("ses_big", {
              location: { directory: "/repo/big" },
              time: { created: 100, updated: 999 },
            }),
            messages: [
              { id: "msg_1", type: "user", text: "a", time: { created: 100 } },
              { id: "msg_2", type: "user", text: "b", time: { created: 101 } },
            ],
          },
        });
      }
      if (url.pathname === "/api/session") {
        return Response.json({
          data: [makeSession("ses_sub", { parentID: "ses_big" })],
          cursor: {},
        });
      }
      return new Response(null, { status: 404 });
    },
    {
      requestms: 40,
      admission: (_signal, lane) => {
        lanes.push(lane);
        return Promise.resolve(() => {});
      },
    },
  );
  try {
    const exported = await exportNativeSession(
      { client: () => client, exportTimeoutMs: 5_000 },
      { sessionID: "opcv2-ses_big" },
    );
    assertEquals(sanitizeParam, "false");
    assertEquals(lanes[0], "background");
    assertEquals(exported.directory, "/repo/big");
    assertEquals(exported.witness, {
      messageCount: 2,
      lastMessageID: "msg_2",
      timeUpdated: 999,
      childIDs: ["opcv2-ses_sub"],
    });
  } finally {
    await close();
  }
});

Deno.test("exportNativeSession maps SessionNotFoundError to V2MissingSession", async () => {
  const { client, close } = makeClient(() =>
    Response.json(
      {
        _tag: "SessionNotFoundError",
        sessionID: "ses_gone",
        message: "Not found",
      },
      { status: 404 },
    )
  );
  try {
    await assertRejects(
      () =>
        exportNativeSession(
          { client: () => client },
          { sessionID: "opcv2-ses_gone" },
        ),
      V2MissingSession,
    );
  } finally {
    await close();
  }
});

Deno.test("classifyImportResponse and importNativeSession handle 200, 409 probes, 400, 5xx and bad payloads", async () => {
  assertEquals(classifyImportResponse(200, {}), { kind: "imported" });
  assertEquals(
    classifyImportResponse(409, { _tag: "ConflictError", message: "exists" }),
    { kind: "conflict", reason: "exists" },
  );
  assertEquals(
    classifyImportResponse(409, {
      _tag: "MessageConflictError",
      message: "msg collision",
    }),
    { kind: "conflict-message", reason: "msg collision" },
  );
  assertEquals(
    classifyImportResponse(400, { message: "schema downgrade" }),
    { kind: "rejected", reason: "schema downgrade" },
  );
  assertEquals(
    classifyImportResponse(503, { message: "overloaded" }),
    { kind: "unknown", reason: "overloaded" },
  );

  let mode:
    | "ok"
    | "conflict-existing"
    | "conflict-message-probe"
    | "conflict-message-tag"
    | "conflict-probe-500"
    | "rejected-400"
    | "unknown-500" = "ok";
  let lastImportBody: unknown;
  const { client, close } = makeClient((url, init) => {
    if (url.pathname === "/api/experimental/session/import") {
      assertEquals(init?.method, "POST");
      lastImportBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (mode === "ok") {
        return Response.json({ data: makeSession("ses_1") });
      }
      if (mode === "conflict-message-tag") {
        return Response.json(
          { _tag: "MessageConflictError", message: "Message already exists" },
          { status: 409 },
        );
      }
      if (
        mode === "conflict-existing" || mode === "conflict-message-probe" ||
        mode === "conflict-probe-500"
      ) {
        return Response.json(
          { _tag: "ConflictError", message: "Conflict" },
          { status: 409 },
        );
      }
      if (mode === "rejected-400") {
        return Response.json(
          { _tag: "InvalidRequestError", message: "Incompatible payload" },
          { status: 400 },
        );
      }
      return Response.json({ message: "Database busy" }, { status: 500 });
    }
    if (url.pathname === "/api/session/ses_1") {
      if (mode === "conflict-existing") {
        return Response.json({ data: makeSession("ses_1") });
      }
      if (mode === "conflict-message-probe") {
        return Response.json(
          {
            _tag: "SessionNotFoundError",
            sessionID: "ses_1",
            message: "Not found",
          },
          { status: 404 },
        );
      }
      return Response.json({ message: "Server error" }, { status: 500 });
    }
    return new Response(null, { status: 404 });
  });
  const payload = {
    info: makeSession("ses_1"),
    messages: [{ id: "msg_1", type: "user", text: "hi", time: { created: 1 } }],
  };
  const deps: SessionTransferDeps = { client: () => client };
  try {
    // 200 imported
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "imported" },
    );
    assertEquals(
      Reflect.get(lastImportBody as object, "location"),
      { directory: "/target/dir" },
    );

    // 409 + session.get 200 -> conflict-existing
    mode = "conflict-existing";
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "conflict-existing", reason: "Conflict" },
    );

    // 409 + session.get 404 -> conflict-message
    mode = "conflict-message-probe";
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "conflict-message", reason: "Conflict" },
    );

    // 409 MessageConflictError -> conflict-message directly
    mode = "conflict-message-tag";
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "conflict-message", reason: "Message already exists" },
    );

    // 409 + session.get 500 -> unknown
    mode = "conflict-probe-500";
    assertEquals(
      (await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      })).outcome,
      "unknown",
    );

    // 400 -> rejected
    mode = "rejected-400";
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "rejected", reason: "Incompatible payload" },
    );

    // 500 -> unknown
    mode = "unknown-500";
    assertEquals(
      await importNativeSession(deps, {
        sessionID: "opcv2-ses_1",
        payload,
        directory: "/target/dir",
      }),
      { outcome: "unknown", reason: "Database busy" },
    );

    // Mismatched payload -> rejected without hitting network
    assertEquals(
      (await importNativeSession(deps, {
        sessionID: "opcv2-ses_other",
        payload,
        directory: "/target/dir",
      })).outcome,
      "rejected",
    );
  } finally {
    await close();
  }
});

Deno.test("removeUnownedNativeSession handles 204, 404 SessionNotFoundError and bare 404", async () => {
  let status = 204;
  let tagged = true;
  const { client, close } = makeClient((url, init) => {
    assertEquals(url.pathname, "/api/session/ses_1");
    assertEquals(init?.method, "DELETE");
    if (status === 204) return new Response(null, { status: 204 });
    if (status === 404 && tagged) {
      return Response.json(
        {
          _tag: "SessionNotFoundError",
          sessionID: "ses_1",
          message: "Missing",
        },
        { status: 404 },
      );
    }
    return new Response(null, { status });
  });
  try {
    assertEquals(
      await removeUnownedNativeSession(client, { sessionID: "opcv2-ses_1" }),
      { removed: true },
    );
    status = 404;
    tagged = true;
    assertEquals(
      await removeUnownedNativeSession(client, { sessionID: "opcv2-ses_1" }),
      { removed: false },
    );
    tagged = false;
    assertEquals(
      await removeUnownedNativeSession(client, { sessionID: "opcv2-ses_1" }),
      { removed: false },
    );
    status = 500;
    await assertRejects(() =>
      removeUnownedNativeSession(client, { sessionID: "opcv2-ses_1" })
    );
  } finally {
    await close();
  }
});

Deno.test({
  name:
    "V2 native credential transfer enables a provider in a warm target model catalog",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 native credential transfer", async () => {
      const fake = new FakeLlm();
      const source = await OpencodeV2Test.start(fake);
      const target = await OpencodeV2Test.start(fake);
      const owner = new AbortController();
      const client = new V2Client(
        await discoverV2(target.serviceFile),
        10_000,
        owner.signal,
      );
      resources().defer("credential transfer client", async () => {
        owner.abort();
        await client.join();
      });
      const sourceTransfer = createSessionTransfer({
        client: () => client,
        credentials: {
          root: source.root,
          database: source.db,
          write: writeNativeFixtureDatabase,
          changed() {},
        },
      });
      const targetTransfer = createSessionTransfer({
        client: () => client,
        credentials: {
          root: target.root,
          database: target.db,
          write: writeNativeFixtureDatabase,
          changed() {},
        },
      });
      const targetModels = async () =>
        (await targetTransfer.availableModels({ directory: target.directory }))
          .items.some(({ provider }) => provider === "openai");
      assert(!await targetModels(), "test provider must begin disabled");
      {
        using db = new DatabaseSync(source.db);
        db.prepare(`
          INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
          VALUES (?, 'openai', 'Test fixture', ?, 1, 1, 1)
        `).run(
          "cred_fixture",
          JSON.stringify({ type: "key", key: crypto.randomUUID() }),
        );
      }
      const { payload } = await sourceTransfer.exportCredentials!({});
      assert(payload !== undefined);
      await targetTransfer.importCredentials!({ payload });
      assert(
        await targetModels(),
        "import must enable the provider in the native catalog",
      );
    }),
});

Deno.test({
  name:
    "V2 native sessionTransfer exports, imports parent/child tree, checks quiescence, catalog, conflict and removeUnownedCopy",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 native sessionTransfer", async () => {
      const fake = new FakeLlm();
      const source = await OpencodeV2Test.start(fake);
      const target = await OpencodeV2Test.start(fake);
      const owner = new AbortController();
      const sourceClient = new V2Client(
        await discoverV2(source.serviceFile),
        10_000,
        owner.signal,
      );
      const targetClient = new V2Client(
        await discoverV2(target.serviceFile),
        10_000,
        owner.signal,
      );
      resources().defer("transfer clients", async () => {
        owner.abort();
        await Promise.allSettled([sourceClient.join(), targetClient.join()]);
      });
      const sourceTransfer = createSessionTransfer({
        client: () => sourceClient,
      });
      const targetTransfer = createSessionTransfer({
        client: () => targetClient,
      });

      // Create parent + child sessions on source with real prompt/reply turns
      const parent = await source.createSession("Transfer parent");
      fake.queue({ chunks: ["Parent answer."] });
      await source.prompt(parent.id, "Parent question");
      await waitFor(
        async () =>
          (await source.api.session.get({ sessionID: parent.nativeID })).time
            .idle,
        Boolean,
      );

      const childRaw = await source.api.session.create({
        parentID: parent.nativeID,
        title: "Transfer child",
        location: { directory: source.directory },
      });
      const childID = `opcv2-${childRaw.id}`;
      fake.queue({ chunks: ["Child answer."] });
      await source.prompt(childID, "Child question");
      await waitFor(
        async () =>
          (await source.api.session.get({ sessionID: childRaw.id })).time.idle,
        Boolean,
      );

      // 1. listNativeSessions enumerates both sessions in asc order
      const listed = await sourceTransfer.listNativeSessions({});
      const listedIDs = listed.items.map((item) => item.id);
      assert(listedIDs.includes(parent.id));
      assert(listedIDs.includes(childID));
      assert(listedIDs.indexOf(parent.id) < listedIDs.indexOf(childID));

      // Native execution can still be active after the persisted idle clock updates.
      await waitFor(
        () => source.api.session.active(),
        (active) => !active[parent.nativeID] && !active[childRaw.id],
      );

      // 2. quiescence proves idle, resolves effectiveSelection via nativeApplied, and builds witness with childIDs
      const parentQ = await sourceTransfer.quiescence({ sessionID: parent.id });
      assertEquals(parentQ.idle, true);
      assertEquals(parentQ.blocked, false);
      assertEquals(parentQ.effectiveSelection.model, {
        provider: "fake",
        model: "scripted",
      });
      assertEquals(parentQ.witness.childIDs, [childID]);
      assert(parentQ.witness.messageCount >= 2);
      assert(parentQ.witness.lastMessageID !== null);

      const childQ = await sourceTransfer.quiescence({ sessionID: childID });
      assertEquals(childQ.idle, true);
      assertEquals(childQ.blocked, false);
      assertEquals(childQ.parentID, parent.id);
      assertEquals(childQ.witness.childIDs, []);

      // 3. availableModels on target includes fake/scripted
      const models = await targetTransfer.availableModels({
        directory: target.directory,
      });
      assert(
        models.items.some((m) =>
          m.provider === "fake" && m.model === "scripted"
        ),
        "target catalog must include fake/scripted",
      );

      // 4. exportSession returns payload and matching witness
      const exportedParent = await sourceTransfer.exportSession({
        sessionID: parent.id,
      });
      assertEquals(exportedParent.witness, parentQ.witness);
      const exportedChild = await sourceTransfer.exportSession({
        sessionID: childID,
      });
      assertEquals(exportedChild.witness, childQ.witness);

      // 5. importSession parent-before-child preserves IDs, parentID and messages on target
      assertEquals(
        await targetTransfer.importSession({
          sessionID: parent.id,
          payload: exportedParent.payload,
          directory: target.directory,
        }),
        { outcome: "imported" },
      );
      assertEquals(
        await targetTransfer.importSession({
          sessionID: childID,
          payload: exportedChild.payload,
          directory: target.directory,
        }),
        { outcome: "imported" },
      );

      const targetParentQ = await targetTransfer.quiescence({
        sessionID: parent.id,
      });
      assertEquals(targetParentQ.idle, true);
      assertEquals(targetParentQ.witness.childIDs, [childID]);
      assertEquals(
        targetParentQ.witness.messageCount,
        parentQ.witness.messageCount,
      );
      assertEquals(
        targetParentQ.witness.lastMessageID,
        parentQ.witness.lastMessageID,
      );

      // 6. Re-importing an existing session reports conflict-existing
      const conflict = await targetTransfer.importSession({
        sessionID: parent.id,
        payload: exportedParent.payload,
        directory: target.directory,
      });
      assertEquals(conflict.outcome, "conflict-existing");

      // 7. removeUnownedCopy deletes target copy (204 -> true, second 404 -> false) and allows clean re-import
      assertEquals(
        await targetTransfer.removeUnownedCopy({ sessionID: childID }),
        { removed: true },
      );
      assertEquals(
        await targetTransfer.removeUnownedCopy({ sessionID: childID }),
        { removed: false },
      );
      assertEquals(
        await targetTransfer.importSession({
          sessionID: childID,
          payload: exportedChild.payload,
          directory: target.directory,
        }),
        { outcome: "imported" },
      );

      // 8. Staged revert on source makes quiescence report blocked
      const messages = await source.api.message.list({
        sessionID: parent.nativeID,
        order: "asc",
        limit: 20,
      });
      const userMessage = messages.data.find((m) => m.type === "user");
      assert(userMessage);
      await source.api.session.revert.stage({
        sessionID: parent.nativeID,
        messageID: userMessage.id,
      });
      const revertedQ = await sourceTransfer.quiescence({
        sessionID: parent.id,
      });
      assertEquals(revertedQ.idle, false);
      assertEquals(revertedQ.blocked, true);
    }),
});
