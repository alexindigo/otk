// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { derivedValue } from "../native-derived.ts";
import {
  OpencodeV2TranscriptDigestSink,
  type V2DigestStorage,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { V2NativeDb } from "../native-db.ts";
import type { V2Client } from "../client.ts";
import { cfg } from "../../../tests/support/config.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { fixtureDigestScheduler } from "../../../tests/support/v2-terminal-reader.ts";
import { legacyTranscriptFixture } from "./legacy-transcript-fixture.ts";

type DigestDelta = Parameters<V2DigestStorage["write"]>[1];

const id = "opcv2-ses_one";
const zero = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};
async function fixture(
  disk = false,
  apiOnly = false,
  requestTranscript?: (
    id: string,
    priority?: "attention" | "background",
  ) => void,
  listBody = false,
) {
  const root = await Deno.makeTempDir({ prefix: "derived-v2-" });
  const db = new DatabaseSync(root + "/native.db"),
    sql = new DatabaseSync(disk ? root + "/digest.db" : ":memory:");
  if (disk) sql.exec("PRAGMA journal_mode=WAL");
  db.exec(
    "CREATE TABLE project(id TEXT,worktree TEXT); INSERT INTO project VALUES('p','/repo'); CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); INSERT INTO session_v2 VALUES('ses_one','p','/repo',NULL,1,1); CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT); CREATE INDEX message_order ON session_message(session_id,seq); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT)",
  );
  for (const m of opencodeV2DigestMigrations.migrations) {
    sql.exec(await Deno.readTextFile(m.sql));
  }
  const native = new V2NativeDb(root + "/native.db");
  const records = new Map<
    string,
    NonNullable<ReturnType<V2DigestStorage["read"]>>
  >();
  const turns: DigestDelta["turns"]["upsert"] = {},
    publications: DigestDelta[] = [];
  const raw = {
    id: "ses_one",
    projectID: "p",
    location: { directory: "/repo" },
    time: { created: 1, updated: 100, busy: 1, idle: 100 },
    cost: 9,
    tokens: zero,
  };
  let bodyReads = 0;
  const client = {
    service: { pid: 1, ...(listBody ? { version: "2.2.6" } : {}) },
    read: <T>(run: (api: unknown) => Promise<T>) =>
      run({
        session: {
          inbox: { list: () => Promise.resolve([]) },
          get: ({ sessionID }: { sessionID: string }) =>
            Promise.resolve({ ...raw, id: sessionID }),
        },
        message: {
          list: () => {
            bodyReads++;
            const data = listBody
              ? db.prepare(
                "SELECT id,type,data FROM session_message ORDER BY seq DESC",
              ).all().map((row) => ({
                id: row.id,
                type: row.type,
                ...JSON.parse(String(row.data)),
              }))
              : [];
            return Promise.resolve({ data, cursor: {} });
          },
        },
      }),
  } as unknown as V2Client;
  const sink = new OpencodeV2TranscriptDigestSink(
    cfg().digest,
    {
      sql,
      transaction: (run) => {
        sql.exec("BEGIN");
        try {
          const result = run();
          sql.exec("COMMIT");
          return result;
        } catch (error) {
          sql.exec("ROLLBACK");
          throw error;
        }
      },
      read: (key) => records.get(key),
      turn: (_id, turn) => turns[turn],
      known: () => [],
      write: (metadata, delta) => {
        records.set(metadata.id, {
          metadata,
          summary: delta.summary,
          deleted: delta.deleted,
          helper: delta.helper ?? records.get(metadata.id)?.helper,
        });
        Object.assign(turns, delta.turns.upsert);
        for (const turn of delta.turns.remove) delete turns[turn];
      },
      publish: ({ delta }) => {
        publications.push(structuredClone(delta));
      },
      diagnostic(_id, error) {
        throw error;
      },
    },
    { requestTranscript },
    {
      prepare: () =>
        Promise.resolve({ client, native: apiOnly ? undefined : native }),
      native: () => apiOnly ? undefined : native,
      check: (signal) => signal.throwIfAborted(),
    },
  );
  const pages: (string | undefined)[] = [];
  if (apiOnly) {
    sink.messages.page = (_id, limit, cursor) => {
      pages.push(cursor);
      const offset = Number(cursor ?? 0);
      const rows = db.prepare(
        "SELECT id,type,data FROM session_message ORDER BY seq DESC LIMIT ? OFFSET ?",
      ).all(limit, offset);
      const count = Number(
        db.prepare("SELECT count(*) AS n FROM session_message").get()!.n,
      );
      return Promise.resolve({
        items: rows.reverse().map((row) => ({
          id: String(row.id),
          type: row.type,
          content: [],
          ...JSON.parse(String(row.data)),
        })),
        ...(offset + rows.length < count
          ? { next: String(offset + rows.length) }
          : {}),
      });
    };
  }
  const seed = (
    key: string,
    seq: number,
    type: string,
    data: Record<string, unknown> = {},
  ) =>
    db.prepare(
      "INSERT OR REPLACE INTO session_message VALUES(?,'ses_one',?,?,?,?)",
    ).run(
      key,
      type,
      seq,
      seq,
      JSON.stringify({
        time: { created: seq, completed: seq + 1 },
        model: { providerID: "p", id: "m" },
        ...data,
      }),
    );
  const step = (messages?: string[]) =>
    sink.step(
      {
        sessionID: id,
        provider: sink.identity,
        revision: 0,
        updated: 100,
        messages,
      },
      { rows: 2, until: Infinity },
      new AbortController().signal,
    );
  const scan = async (messages?: string[]) => {
    let slices = 0;
    while (await step(messages)) {
      if (++slices > 50) throw new Error("scan did not converge");
    }
  };
  return {
    client,
    bodyReads: () => bodyReads,
    sink,
    sql,
    db,
    seed,
    step,
    scan,
    turns,
    publications,
    records,
    pages,
    saved: () => records.get(id),
    close: async () => {
      sink.close();
      native.close();
      db.close();
      sql.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test("V2 page metadata does not wait for publication of derived usage", async () => {
  const f = await fixture();
  try {
    f.seed("prompt", 1, "user");
    f.seed("reply", 2, "assistant", { cost: 1, tokens: zero });
    f.sink.storage.publish = () => {
      throw new Error("Digest publication is unavailable");
    };
    const result = await f.sink.transcriptMetadata(
      id,
      ["prompt"],
      new AbortController().signal,
      undefined,
      { messageID: "prompt", created: 1 },
    );
    assertEquals(result.prompt?.id, "prompt");
    assertEquals(result.boundaries, [{
      turnID: "prompt",
      firstID: "reply",
      lastID: "reply",
      complete: true,
    }]);
  } finally {
    await f.close();
  }
});

Deno.test("V2 first foreground page returns facts and requests coverage separately", async () => {
  const demanded: unknown[] = [];
  const factDemands: unknown[] = [];
  const f = await fixture(false, false, (id, priority) => {
    factDemands.push([id, priority]);
  }, true);
  const read = (
    input: Parameters<typeof f.sink.readTranscriptFacts>[0],
    signal: AbortSignal,
  ) => f.sink.readTranscriptFacts(input, signal);
  const transcript = legacyTranscriptFixture({
    client: () => f.client,
    policy: cfg().messages,
    publication: testPublication(),
    facts: read,
    requestTranscriptCoverage(id, priority) {
      demanded.push([id, priority]);
    },
    content() {},
    invalidated() {},
    diagnostic() {},
  });
  try {
    f.seed("prompt", 1, "user", { text: "Prompt" });
    f.seed("reply", 2, "assistant", {
      cost: 1,
      tokens: zero,
      content: [{
        id: "ask",
        type: "tool",
        name: "question",
        state: { status: "completed", input: {}, content: [] },
        time: { created: 2, ran: 2, completed: 3 },
      }],
    });
    f.sink.storage.publish = () => {
      throw new Error("Digest publication is unavailable");
    };
    const signal = new AbortController().signal;
    const page = await transcript.page(id, undefined, signal, () => {
      assertEquals(demanded, [], "the page seals before it requests coverage");
      assertEquals(factDemands, [], "the facts read does not request coverage");
    }, true);
    assertEquals(page.prompt?.id, "prompt");
    assertEquals(page.items.map((message) => message.id), ["prompt", "reply"]);
    const reply = page.items.find((message) => message.id === "reply");
    assert(reply?.role === "assistant");
    assertEquals(reply.replyTo, "prompt");
    assertEquals(page.turns.prompt.boundary, {
      turnID: "prompt",
      firstID: "reply",
      lastID: "reply",
      complete: true,
    });
    assertEquals(page.questionTurns?.map((turn) => turn.calls), [["ask"]]);
    await read(
      { sessionID: id, messages: ["reply"], foreground: true },
      signal,
    );
    assertEquals(factDemands, []);
    assertEquals(f.records.size, 0);
    assertEquals(f.bodyReads(), 1);
    assertEquals(demanded, [[id, "attention"]]);
  } finally {
    await transcript.stop();
    await f.close();
  }
});

Deno.test("V2 coherent publications omit absent errors and clear retained failures", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    for (let n = 2; n < 7; n++) {
      f.seed(`a${n}`, n, "assistant", { cost: 1, tokens: zero });
    }
    f.seed("idle", 7, "idle");
    await f.scan();
    assertEquals(Object.hasOwn(f.saved()!.summary, "error"), false);
    f.saved()!.summary.error = "Previous source failure";
    f.seed("a6", 6, "assistant", { cost: 2, tokens: zero });
    f.sink.invalidate(id, 2);
    await f.scan();
    for (const delta of f.publications) {
      assertEquals(Object.hasOwn(delta.summary, "error"), false);
      assertEquals(delta.summary, JSON.parse(JSON.stringify(delta.summary)));
    }
    assertEquals(Object.hasOwn(f.saved()!.summary, "error"), false);
    assertEquals(derivedValue(f.saved()!.summary.total)?.cost, 9);
  } finally {
    await f.close();
  }
});

Deno.test("V2 covered turn and opened detail use one working-time result across resumed gaps", async () => {
  const f = await fixture();
  try {
    const later = 1000 + 10 * 86400000;
    f.seed("u", 1, "user");
    f.seed("a1", 1000, "assistant", {
      tokens: zero,
      time: { created: 1000, streamed: 1500, completed: 1500 },
    });
    f.seed("a2", later, "assistant", {
      tokens: zero,
      time: { created: later, streamed: later + 500, completed: later + 500 },
    });
    f.seed("idle", later + 1000, "idle");
    await f.scan();
    const timing = derivedValue(f.turns.u)?.timing;
    assertEquals(timing, {
      state: "known",
      start: 1000,
      end: later + 500,
      workingMs: 1000,
    });
    const detail = await f.sink.detail(id, "u", new AbortController().signal);
    assertEquals(detail.summary.timing, timing);
    assertEquals(
      detail.calls.map((call) =>
        call.timing?.state === "known" ? call.timing.workingMs : null
      ),
      [500, 500],
    );
    f.seed("a1", 1000, "assistant", {
      tokens: zero,
      time: { created: 1000, streamed: 1500 },
    });
    f.sink.invalidate(id, 1);
    await f.scan();
    assertEquals(derivedValue(f.turns.u)?.timing, {
      state: "unknown",
      start: 1000,
      terminal: true,
      reason: "missing-end",
    });
    const lost = await f.sink.detail(id, "u", new AbortController().signal);
    assertEquals(lost.calls[0].timing?.state, "unknown");
  } finally {
    await f.close();
  }
});

Deno.test("V2 retired connection cannot commit a held API page", async () => {
  const f = await fixture(false, true);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const page = f.sink.messages.page.bind(f.sink.messages);
  f.sink.messages.page = async (...args) => {
    const value = await page(...args);
    entered.resolve();
    await release.promise;
    return value;
  };
  try {
    f.seed("u", 1, "user");
    f.seed("a", 2, "assistant", { cost: 1, tokens: zero });
    const pending = f.step();
    await entered.promise;
    f.sink.connection(1);
    const before = f.sql.prepare("SELECT total_changes() AS n").get()!.n;
    release.resolve();
    assertEquals(await pending, "reconcile");
    assertEquals(f.sql.prepare("SELECT total_changes() AS n").get()!.n, before);
    assertEquals(f.publications, []);
    f.sink.messages.page = page;
    await f.scan();
    assertEquals(derivedValue(f.turns.u)?.calls, 1);
    assertEquals(
      f.turns.u.state === "known" &&
        f.turns.u.witness.source.endsWith("connection:1"),
      true,
    );
  } finally {
    release.resolve();
    await f.close();
  }
});

Deno.test("V2 API selected refresh restarts the full cursor domain and retains older contributions", async () => {
  const f = await fixture(false, true);
  try {
    f.seed("u", 1, "user");
    for (let n = 2; n <= 7; n++) {
      f.seed(`a${n}`, n, "assistant", { cost: 1, tokens: zero });
    }
    await f.scan();
    assertEquals(derivedValue(f.turns.u)?.cost, 6);
    f.seed("a2", 2, "assistant", { cost: 10, tokens: zero });
    const before = structuredClone(f.turns.u);
    f.pages.length = 0;
    f.sink.invalidate(id, 1, ["a2"]);
    await f.step(["a2"]);
    assertEquals(
      f.turns.u,
      before,
      "an unrelated first page is not a selected replacement",
    );
    await f.scan(["a2"]);
    assertEquals(derivedValue(f.turns.u)?.cost, 15);
    assertEquals(
      f.sql.prepare("SELECT count(*) AS n FROM opcv2_transcript_header").get()!
        .n,
      7,
    );
    assertEquals(f.pages.length > 1, true);
  } finally {
    await f.close();
  }
});

Deno.test("V2 selected idle dependencies refresh both old and new turns across bounded batches", async () => {
  const f = await fixture();
  const final = (key: string) => {
    const turn = f.turns[key];
    return turn.state === "known" && turn.final;
  };
  try {
    for (let n = 0; n < 4; n++) {
      f.seed(`u${n}`, n * 10 + 1, "user");
      f.seed(`a${n}`, n * 10 + 2, "assistant", { cost: 1, tokens: zero });
    }
    await f.scan();
    // Superseded turns u0..u2 are followed by subsequent user anchors (final: true);
    // only tail turn u3 has no following boundary yet (final: false).
    for (let n = 0; n < 3; n++) {
      assertEquals(final(`u${n}`), true);
    }
    assertEquals(final("u3"), false);
    const keys = ["i0", "i1", "i2", "i3"];
    for (let n = 0; n < 4; n++) f.seed(keys[n], n * 10 + 3, "idle");
    const retained = structuredClone(f.turns);
    f.sink.invalidate(id, 1, keys);
    await f.step(keys);
    assertEquals(
      f.turns,
      retained,
      "partial selected replacement cannot publish half a group",
    );
    await f.scan(keys);
    for (let n = 0; n < 4; n++) {
      assertEquals(
        final(`u${n}`),
        true,
      );
    }
    f.db.exec("DELETE FROM session_message WHERE type='idle'");
    f.sink.invalidate(id, 2, keys);
    await f.scan(keys);
    for (let n = 0; n < 3; n++) {
      assertEquals(final(`u${n}`), true);
    }
    assertEquals(final("u3"), false);
    f.seed("moving", 33, "idle");
    f.sink.invalidate(id, 3, ["moving"]);
    await f.scan(["moving"]);
    assertEquals(f.turns.u3.state === "known" && f.turns.u3.final, true);
    f.seed("moving", 3, "idle");
    f.sink.invalidate(id, 4, ["moving"]);
    await f.scan(["moving"]);
    assertEquals(f.turns.u3.state === "known" && f.turns.u3.final, false);
    assertEquals(f.turns.u0.state === "known" && f.turns.u0.final, true);
    f.seed("moving", 33, "idle");
    f.sink.invalidate(id, 5, ["moving"]);
    await f.scan(["moving"]);
    assertEquals(f.turns.u3.state === "known" && f.turns.u3.final, true);
  } finally {
    await f.close();
  }
});

Deno.test("V2 retains covered results while rebuilding and retires removed turns after the sweep", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    for (let n = 2; n < 7; n++) {
      f.seed(`a${n}`, n, "assistant", { cost: 1, tokens: zero });
    }
    f.seed("idle", 7, "idle");
    await f.step();
    assertEquals(f.turns.u?.state === "known" && f.turns.u.final, false);
    await f.scan();
    const before = structuredClone(f.turns.u),
      total = structuredClone(f.saved()?.summary.total);
    f.seed("a6", 6, "assistant", { cost: 2, tokens: zero });
    f.sink.invalidate(id, 1);
    await f.step();
    assertEquals(
      f.turns.u,
      before,
      "partial replacement must retain the committed turn",
    );
    assertEquals(f.saved()?.summary.total, total);
    await f.scan();
    assertEquals(derivedValue(f.turns.u)?.cost, 6);
    f.db.exec("DELETE FROM session_message WHERE type='assistant'");
    f.sink.invalidate(id, 2);
    await f.scan();
    assertEquals(f.turns.u, undefined);
  } finally {
    await f.close();
  }
});

Deno.test("V2 fully indexed idle population schedules no digest work or SQLite writes", async () => {
  const f = await fixture(true), keys: string[] = [];
  const policy = { ...cfg().digest, cpu: 1, background: true, idlems: 1 };
  let steps = 0, helperSteps = 0;
  const scheduler = fixtureDigestScheduler(policy);
  scheduler.register({
    identity: f.sink.identity,
    catalog: f.sink.catalog.bind(f.sink),
    detail: f.sink.detail.bind(f.sink),
    close() {},
    step: (...args) => {
      steps++;
      if (args[0].projection === "helper") helperSteps++;
      return f.sink.step(...args);
    },
  });
  try {
    f.db.exec("BEGIN");
    for (let n = 0; n < 4900; n++) {
      const key = `ses_idle${n}`;
      keys.push(`opcv2-${key}`);
      f.db.prepare("INSERT INTO session_v2 VALUES(?,'p','/repo',NULL,1,1)").run(
        key,
      );
      for (
        const [type, seq] of [["user", 1], ["assistant", 2], [
          "idle",
          3,
        ]] as const
      ) {
        f.db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
          `${key}-${type}`,
          key,
          type,
          seq,
          seq,
          JSON.stringify({
            time: { created: seq, completed: seq + 1 },
            cost: 0,
            tokens: zero,
          }),
        );
      }
    }
    f.db.exec("COMMIT");
    for (const sessionID of keys) {
      scheduler.enqueue(
        { provider: f.sink.identity, sessionID, updated: 1 },
        "background",
      );
      if (f.sink.requestHelper(sessionID, false)) {
        scheduler.enqueue(
          {
            provider: f.sink.identity,
            sessionID,
            updated: 1,
            projection: "helper",
          },
          "background",
        );
      }
    }
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await new Promise((r) => setTimeout(r, 0));
    }
    assertEquals(f.records.size, keys.length);
    for (const key of keys) assertEquals(f.sink.pending(key), false);
    assertEquals(helperSteps, keys.length);
    const before = {
      steps,
      helperSteps,
      publications: f.publications.length,
      changes: f.sql.prepare("SELECT total_changes() AS n").get()!.n,
    };
    for (let turn = 0; turn < 100; turn++) {
      for (const key of keys) {
        assertEquals(f.sink.requestHelper(key, false), false);
      }
      scheduler.setScope("viewer", {
        directory: "/repo",
        sessions: keys.slice(0, 20),
      });
      assertEquals(await scheduler.tick(), false);
    }
    assertEquals({
      steps,
      helperSteps,
      publications: f.publications.length,
      changes: f.sql.prepare("SELECT total_changes() AS n").get()!.n,
    }, before);
    console.info(
      `idle population=${keys.length}: additional digest/helper steps=0, publications=0, SQLite writes=0`,
    );
  } finally {
    await scheduler.stop();
    await f.close();
  }
});

Deno.test("V2 latest reported context keeps its call through unreported replies and accepts reported zero", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    f.seed("reported", 2, "assistant", { tokens: { ...zero, input: 30 } });
    f.seed("unreported", 3, "assistant");
    await f.scan();
    assertEquals(derivedValue(f.saved()?.summary.last)?.callID, "reported");
    f.seed("zero", 4, "assistant", { tokens: zero });
    f.sink.invalidate(id, 1);
    await f.scan();
    assertEquals(derivedValue(f.saved()?.summary.last)?.callID, "zero");
    assertEquals(derivedValue(f.saved()?.summary.last)?.context?.input, 0);
  } finally {
    await f.close();
  }
});

Deno.test("V2 an interrupted native terminal finalizes coverage independently of missing call clocks", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    f.seed("a", 2, "assistant", { time: { created: 2 } });
    f.seed("idle", 3, "idle", { outcome: "interrupted" });
    await f.scan();
    assertEquals(f.turns.u.state === "known" && f.turns.u.final, true);
    assertEquals(derivedValue(f.turns.u)?.time?.end, undefined);
  } finally {
    await f.close();
  }
});

Deno.test("V2 completed sessions do no digest work on repeated idle admission", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    f.seed("a", 2, "assistant", { cost: 1, tokens: zero });
    await f.scan();
    const before = f.publications.length;
    for (let n = 0; n < 20; n++) {
      assertEquals(f.sink.pending(id), false);
      await f.step();
    }
    assertEquals(
      f.publications.length,
      before,
      "idle admission must not schedule digest commits",
    );
    const retained = structuredClone(f.turns.u);
    f.sink.connection(1);
    assertEquals(f.sink.pending(id), true);
    await f.step();
    assertEquals(derivedValue(f.turns.u), derivedValue(retained));
    await f.scan();
    assertEquals(f.sink.pending(id), false);
    assertEquals(
      f.turns.u.state === "known" &&
        f.turns.u.witness.source.endsWith("connection:1"),
      true,
    );
  } finally {
    await f.close();
  }
});

Deno.test("V2 targets changed identities after coverage and never rereads unchanged headers", async () => {
  const f = await fixture();
  try {
    f.seed("u", 1, "user");
    for (let n = 2; n <= 20; n++) {
      f.seed(`a${n}`, n, "assistant", { cost: 1, tokens: zero });
    }
    f.seed("idle", 21, "idle");
    await f.scan();
    assertEquals(f.turns.u.state === "known" && f.turns.u.final, true);
    const read = f.sink.transcript.sqlHeaders.bind(f.sink.transcript),
      selections: (readonly string[] | undefined)[] = [];
    f.sink.transcript.sqlHeaders = (...args) => {
      selections.push(args[3]);
      return read(...args);
    };
    f.seed("a10", 10, "assistant", { cost: 5, tokens: zero });
    f.sink.invalidate(id, 1, ["a10"]);
    await f.scan(["a10"]);
    assertEquals(selections, [["a10"]]);
    assertEquals(derivedValue(f.turns.u)?.cost, 23);
    f.seed("a11", 11, "assistant", { cost: 3, tokens: zero });
    f.sink.invalidate(id, 2, ["a11"]);
    await f.scan();
    assertEquals(
      derivedValue(f.turns.u)?.cost,
      25,
      "lost fine keys require a full bounded reconciliation",
    );
    const before = structuredClone(f.turns.u);
    f.sink.invalidate(id, 3);
    await f.step();
    f.seed("a20", 20, "assistant", { cost: 9, tokens: zero });
    f.sink.invalidate(id, 4);
    await f.scan();
    assertEquals(derivedValue(f.turns.u)?.cost, 33);
    assertEquals(before.state === "known" && before.value.cost, 25);
    const retained = structuredClone(f.turns.u), keys = ["a10", "a11", "a12"];
    for (const key of keys) {
      f.seed(key, Number(key.slice(1)), "assistant", {
        cost: 10,
        tokens: zero,
      });
    }
    f.sink.invalidate(id, 5, keys);
    await f.step(keys);
    assertEquals(
      f.turns.u,
      retained,
      "one targeted batch cannot publish half of a covered replacement group",
    );
    await f.scan(keys);
    assertEquals(derivedValue(f.turns.u)?.cost, 54);
  } finally {
    await f.close();
  }
});

Deno.test("V2 a covered terminal turn becomes final before unrelated historical backfill", async () => {
  const f = await fixture();
  try {
    for (let n = 1; n < 8; n++) f.seed(`old${n}`, n, "user");
    f.seed("u", 10, "user");
    f.seed("reply", 11, "assistant", { cost: 1, tokens: zero });
    f.seed("idle", 12, "idle");
    await f.step();
    assertEquals(
      f.turns.u,
      undefined,
      "calls without their covered prompt cannot be final",
    );
    await f.step();
    assertEquals(f.sink.pending(id), true);
    assertEquals(f.turns.u.state === "known" && f.turns.u.final, true);
    assertEquals(derivedValue(f.turns.u)?.calls, 1);
  } finally {
    await f.close();
  }
});

Deno.test("2.479: broadly invalidated 250+ message V2 session covers newest turn on Slice 1 and converges alongside continuously updated newer sessions", async () => {
  const f = await fixture(true);
  const hotNativeID = "ses_hot";
  const hotID = `opcv2-${hotNativeID}`;
  const policy = {
    ...cfg().digest,
    batch: 50,
    parallel: 1,
    cpu: 1,
    background: true,
    idlems: 0,
  };
  const scheduler = fixtureDigestScheduler(policy);
  let bigSlices = 0;
  let hotSlices = 0;
  let slice1NewestCovered = false;
  const turnCount = 84; // 84 x 3 = 252 messages -> 6 bounded slices at batch=50
  const newestTurnID = `u_${turnCount}`;

  scheduler.register({
    identity: f.sink.identity,
    catalog: f.sink.catalog.bind(f.sink),
    detail: f.sink.detail.bind(f.sink),
    close() {},
    async step(job, budget, signal, execution) {
      const cursor = await f.sink.step(job, budget, signal, execution);
      if (job.sessionID === id) {
        bigSlices++;
        if (bigSlices === 1) {
          const newest = f.turns[newestTurnID];
          slice1NewestCovered = newest?.state === "known" && newest.final;
        }
      } else if (job.sessionID === hotID) {
        hotSlices++;
      }
      return cursor;
    },
  });

  try {
    // Seed 252 messages (84 complete turns) in ses_one and a small newer session ses_hot.
    f.db.exec("BEGIN");
    f.db.prepare("INSERT INTO session_v2 VALUES(?,'p','/repo',NULL,1,500)").run(
      hotNativeID,
    );
    for (let t = 1; t <= turnCount; t++) {
      const base = (t - 1) * 3;
      f.seed(`u_${t}`, base + 1, "user");
      f.seed(`a_${t}`, base + 2, "assistant", { cost: 1, tokens: zero });
      f.seed(`i_${t}`, base + 3, "idle", { outcome: "succeeded" });
    }
    for (
      const [type, seq] of [["user", 1], ["assistant", 2], ["idle", 3]] as const
    ) {
      f.db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
        `hot_${type}_${seq}`,
        hotNativeID,
        type,
        seq,
        seq,
        JSON.stringify({
          time: { created: seq, completed: seq + 1 },
          model: { providerID: "p", id: "m" },
          ...(type === "assistant" ? { cost: 1, tokens: zero } : {}),
          ...(type === "idle" ? { outcome: "succeeded" } : {}),
        }),
      );
    }
    f.db.exec("COMMIT");

    // Broadly invalidate id (complete=0, exhausted=0, source=NULL, after_seq=NULL, targeted=0).
    f.sink.invalidate(id, 1);
    const scanBefore = f.sql.prepare(
      "SELECT complete, exhausted, source, after_seq, targeted FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(id) as {
      complete: number;
      exhausted: number;
      source: string | null;
      after_seq: number | null;
      targeted: number;
    };
    assertEquals(scanBefore, {
      complete: 0,
      exhausted: 0,
      source: null,
      after_seq: null,
      targeted: 0,
    });

    scheduler.enqueue(
      {
        provider: f.sink.identity,
        sessionID: id,
        directory: "/repo",
        updated: 100,
      },
      "background",
    );
    scheduler.enqueue(
      {
        provider: f.sink.identity,
        sessionID: hotID,
        directory: "/repo",
        updated: 500,
      },
      "background",
    );

    // Continuously invalidate and re-enqueue the newer session while id drains across bounded slices.
    let hotRequeues = 0;
    const maxHotRequeues = 8;
    let lastHotSlices = 0;
    while (scheduler.queued || scheduler.executing) {
      if (!await scheduler.tick()) await new Promise((r) => setTimeout(r, 0));
      if (
        hotSlices > lastHotSlices &&
        hotRequeues < maxHotRequeues &&
        f.sink.pending(id)
      ) {
        lastHotSlices = hotSlices;
        hotRequeues++;
        f.sink.invalidate(hotID, 1 + hotRequeues);
        scheduler.enqueue(
          {
            provider: f.sink.identity,
            sessionID: hotID,
            directory: "/repo",
            updated: 500 + hotRequeues,
          },
          "background",
        );
      }
    }

    assertEquals(slice1NewestCovered, true);
    assert(
      bigSlices >= 5,
      `expected >= 5 bounded slices for 252 messages at batch=50, got ${bigSlices}`,
    );
    assert(
      hotRequeues >= 4,
      `expected hot session to interleave repeatedly while big session drained, got ${hotRequeues}`,
    );
    assertEquals(f.sink.pending(id), false);
    const scanAfter = f.sql.prepare(
      "SELECT complete, exhausted FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(id) as { complete: number; exhausted: number };
    assertEquals(scanAfter, { complete: 1, exhausted: 1 });
    assertEquals(f.records.get(id)?.summary.state, "ready");
    assertEquals(f.records.get(id)?.summary.messageCount, turnCount * 3);
    assertEquals(derivedValue(f.turns[newestTurnID])?.calls, 1);
    assertEquals(derivedValue(f.turns.u_1)?.calls, 1);
  } finally {
    await scheduler.stop();
    await f.close();
  }
});
