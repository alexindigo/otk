// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { registration } from "../registration.ts";
import type { Info, RawPart, Session } from "../types.ts";
import { Messages } from "../messages.ts";
import { Client } from "../client.ts";
import { BootstrapDb } from "../db.ts";
import { requireHostedCapability as requireCapability } from "../../../tests/support/hosted-registration.ts";

for (const mode of ["SQL", "API"] as const) {
  test(`large reverted sessions and task cards use bounded ${mode} reads without changing their metadata`, async () => {
    const db = join(await tempDir("native-history-"), "missing.db");
    const session: Session = {
      id: "parent",
      projectID: "project",
      directory: "/project",
      title: "Parent",
      time: { created: 1, updated: 2000 },
      revert: { messageID: "msg_000500" },
    };
    const messages = Array.from({ length: 1201 }, (_, i) => ({
      info: {
        id: `msg_${String(i).padStart(6, "0")}`,
        sessionID: "child",
        role: i % 2 ? "assistant" : "user",
        agent: "general",
        time: { created: i, ...(i % 2 ? { completed: i + 1 } : {}) },
      } as Info,
      parts: i % 2
        ? [{
          id: `part_${i}`,
          messageID: `msg_${String(i).padStart(6, "0")}`,
          sessionID: "child",
          type: "tool",
          tool: "bash",
          state: {
            status: i === 1199 ? "pending" : "completed",
            input: {},
            title: `Tool ${i}`,
            output: "Large child output ".repeat(1000),
            time: { start: 1, end: i + 1 },
          },
        } as RawPart]
        : [{
          id: `prompt_${i}`,
          messageID: `msg_${String(i).padStart(6, "0")}`,
          sessionID: "parent",
          type: "text",
          text: `Real prompt ${i}`,
        } as RawPart],
    }));
    const task: RawPart = {
      id: "task",
      sessionID: "parent",
      messageID: "first",
      type: "tool",
      tool: "task",
      state: {
        status: "completed",
        input: { description: "Inspection", subagent_type: "general" },
        metadata: { sessionId: "child" },
        time: { start: 0, end: 1 },
      },
    };
    if (mode === "SQL") {
      // The stock 1.18.34 schema, not a hand-written approximation.
      await Deno.copyFile(
        new URL(
          "../../../tests/fixtures/opencode1/history-1.18.34-v4.db",
          import.meta.url,
        ),
        db,
      );
      const writer = new DatabaseSync(db);
      writer.exec("BEGIN");
      const clone = writer.prepare(
        "INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) SELECT ?,project_id,?,?,?,version,?,? FROM session LIMIT 1",
      );
      for (const id of ["parent", "child"]) {
        clone.run(
          id,
          id,
          session.directory,
          id,
          session.time.created,
          session.time.updated,
        );
      }
      const message = writer.prepare(
        "INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)",
      );
      const part = writer.prepare(
        "INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)",
      );
      for (const item of messages) {
        message.run(
          item.info.id,
          "parent",
          item.info.time.created,
          1,
          JSON.stringify(item.info),
        );
        const childID = `child_${item.info.id}`;
        message.run(
          childID,
          "child",
          item.info.time.created,
          1,
          JSON.stringify(item.info),
        );
        for (const raw of item.parts) {
          if (item.info.role === "user") {
            const parentPart = {
              ...raw,
              id: `parent_${raw.id}`,
              sessionID: "parent",
            };
            part.run(
              parentPart.id,
              item.info.id,
              "parent",
              1,
              1,
              JSON.stringify(parentPart),
            );
          }
          part.run(raw.id, childID, "child", 1, 1, JSON.stringify(raw));
        }
      }
      writer.exec("COMMIT");
      writer.close();
      const reader = new BootstrapDb(db);
      const prepare = DatabaseSync.prototype.prepare;
      let pages = 0;
      try {
        DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql) {
          const statement = prepare.call(this, sql);
          const all = statement.all.bind(statement);
          statement.all = (...params) => {
            const rows: ReturnType<typeof all> = Reflect.apply(
              all,
              statement,
              params,
            );
            assert(
              sql.includes("LIMIT 100"),
              "Metadata row reads must have a SQL bound",
            );
            assert(
              rows.length <= 100,
              `Oversized SQL metadata page: ${rows.length}`,
            );
            pages++;
            return rows;
          };
          return statement;
        };
        const projected = [...reader.taskMessages("opcv1-child")!];
        assert(!JSON.stringify(projected).includes("Large child output"));
        assertEquals(projected.filter((item) => item.parts.length).length, 600);
        assert(pages > 20, "Large histories must span bounded SQL reads");
      } finally {
        DatabaseSync.prototype.prepare = prepare;
        reader.close();
      }
    }
    const beforeDb = mode === "SQL" ? await Deno.readFile(db) : undefined;
    const reads: URL[] = [];
    const fetcher: typeof fetch = (input) => {
      const url = new URL(String(input));
      reads.push(url);
      if (url.pathname === "/session/parent") {
        return Promise.resolve(Response.json(session));
      }
      if (url.pathname === "/agent") return Promise.resolve(Response.json([]));
      assert(
        /\/session\/(parent|child)\/message$/.test(url.pathname),
        url.pathname,
      );
      const limit = Number(url.searchParams.get("limit"));
      assert(
        Number.isInteger(limit) && limit > 0 && limit <= 200,
        `Unbounded read: ${url}`,
      );
      if (mode === "SQL") {
        assertEquals(
          limit,
          10,
          "SQL metadata must not fetch histories over HTTP",
        );
      }
      if (
        url.pathname === "/session/parent/message" &&
        !url.searchParams.has("before") && limit === 10
      ) {
        return Promise.resolve(
          Response.json([{
            info: { ...messages[0].info, id: "first", sessionID: "parent" },
            parts: [task],
          }]),
        );
      }
      const end = Number(url.searchParams.get("before") ?? messages.length);
      const start = Math.max(0, end - limit);
      return Promise.resolve(Response.json(messages.slice(start, end), {
        headers: start ? { "x-next-cursor": String(start) } : {},
      }));
    };
    const declared = registration(
      {
        ...cfg(),
        harness: {
          url: "http://fixture",
          username: "opencode",
          password: "",
          db,
          heartbeattimeout: 25,
          reconnectmax: 30,
          requestms: 60000,
        },
        index: { days: 30 },
        messages: fixtureMessagePolicy,
      },
      fetcher,
    );
    const adapter = hostedRegistration(declared, fixtureMessagePolicy);
    const taskMessages = BootstrapDb.prototype.taskMessages;
    let helperScans = 0;
    BootstrapDb.prototype.taskMessages = function (id) {
      helperScans++;
      return taskMessages.call(this, id);
    };
    try {
      assertEquals(
        (await adapter.core.getSession("opcv1-parent")).revert?.messageIDs,
        messages.filter((m) => m.info.id >= session.revert!.messageID).map((
          m,
        ) => m.info.id),
      );
      // Directory resolution for native @-agent completion must not fetch transcript content.
      const before = reads.length;
      await requireCapability(adapter.capabilities, "agents").listAgents(
        "opcv1-parent",
      );
      assertEquals(reads.slice(before).map((url) => url.pathname), [
        "/session/parent",
        "/agent",
      ]);
      delete session.revert;
      await adapter.core.getSession("opcv1-parent");
      const result = await adapter.core.listMessages("opcv1-parent", {});
      assertEquals(
        helperScans,
        0,
        "Parent pages must never scan helper SQL metadata",
      );
      assertEquals(
        reads.filter((url) => url.pathname === "/session/child/message").length,
        0,
        "Parent pages must never scan helpers",
      );
      const part = result.items[0].parts[0];
      assert(part.kind === "tool" && part.call.tool === "task");
      assertEquals(part.call.progress, {
        state: "unavailable",
        revision: 0,
        progress: { state: "unavailable" },
      });
      assert(!JSON.stringify(result).includes("Large child output"));
      assertEquals(
        reads.filter((url) => url.pathname === "/session/child/message").length,
        0,
      );
    } finally {
      BootstrapDb.prototype.taskMessages = taskMessages;
      await adapter.core.stop();
    }
    if (beforeDb) assertEquals(await Deno.readFile(db), beforeDb);
  });
}

test("message collection owner rejects stock's unbounded limit values and stalled cursors", async () => {
  let calls = 0;
  const client = new Client({
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 60000,
  }, () => {
    calls++;
    return Promise.resolve(
      Response.json([{ info: {}, parts: [] }], {
        headers: { "x-next-cursor": "same" },
      }),
    );
  });
  const messages = new Messages(client, () => undefined);
  for (const limit of [0, -1, NaN, Infinity, 0.5, 201, undefined]) {
    await assertRejects(
      () => messages.page("session", limit as number),
      Error,
      "limit must be 1..200",
    );
  }
  assertEquals(calls, 0);
  await assertRejects(
    () => messages.page("opcv1-session", 100, "same"),
    Error,
    "pagination did not advance",
  );
  assertEquals(calls, 1);
});
