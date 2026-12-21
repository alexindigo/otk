// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { registration } from "../registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { tempDir, test } from "../../../tests/support/resources.ts";
for (const mode of ["SQL", "API", "incompatible SQL", "foreign SQL"]) {
  const sql = mode === "SQL";
  test(`revert projection fixes native message identities at stage (${mode})`, async function testRevertProjection() {
    const db = join(await tempDir("revert-projection-"), "native.db");
    const boundaryText = "Boundary\n  prompt " + "x".repeat(250);
    const messages = Array.from({ length: 55 }, (_, i) => {
      const id = `msg_${String(i).padStart(4, "0")}`;
      return {
        info: {
          id,
          sessionID: "source",
          role: "user",
          agent: "build",
          time: { created: i + 1 },
        },
        parts: [
          {
            id: `part_${i}a`,
            messageID: id,
            sessionID: "source",
            type: "text",
            text: i === 0 ? boundaryText : `Prompt ${i}`,
          },
          ...(i === 0
            ? [{
              id: "part_0b",
              messageID: id,
              sessionID: "source",
              type: "file",
              filename: "image.png",
              mime: "image/png",
              url: "data:image/png;base64,YWJj",
            }]
            : []),
        ],
      };
    });
    if (sql || mode === "foreign SQL") {
      await Deno.copyFile(
        new URL(
          "../../../tests/fixtures/opencode1/history-1.18.34-v4.db",
          import.meta.url,
        ),
        db,
      );
      const writer = new DatabaseSync(db);
      writer.exec("BEGIN");
      writer.prepare(
        "INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) SELECT 'source',project_id,'source',?,'Source',version,1,99 FROM session LIMIT 1",
      ).run(sql ? "/project" : "/foreign");
      for (const m of messages) {
        writer.prepare(
          "INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)",
        ).run(
          m.info.id,
          "source",
          m.info.time.created,
          1,
          JSON.stringify(m.info),
        );
        for (const p of m.parts) {
          const data = mode === "foreign SQL" && p.type === "text"
            ? { ...p, text: "Foreign cached prompt" }
            : p;
          writer.prepare(
            "INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)",
          ).run(p.id, m.info.id, "source", 1, 1, JSON.stringify(data));
        }
      }
      writer.exec("COMMIT");
      writer.close();
    }
    if (mode === "incompatible SQL") {
      const writer = new DatabaseSync(db);
      writer.exec(
        "CREATE TABLE session(id TEXT,directory TEXT,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,data TEXT)",
      );
      writer.close();
    }
    const bytes = mode !== "API" ? await Deno.readFile(db) : undefined;
    let pages = 0;
    const adapter = hostedRegistration(
      registration(
        {
          ...cfg(),
          harness: {
            url: "http://fixture",
            username: "",
            password: "",
            db,
            heartbeattimeout: 25,
            reconnectmax: 30,
            requestms: 60000,
          },
          index: { days: 30 },
          messages: fixtureMessagePolicy,
        },
        (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/session/source") {
            return Promise.resolve(
              Response.json({
                id: "source",
                projectID: "p",
                directory: "/project",
                title: "Source",
                time: { created: 1, updated: 99 },
                revert: { messageID: "msg_0000" },
              }),
            );
          }
          pages++;
          assert(url.pathname.startsWith("/session/source/message"));
          if (url.pathname.endsWith("/msg_0000")) {
            return Promise.resolve(Response.json(messages[0]));
          }
          const limit = Number(url.searchParams.get("limit"));
          assert(limit > 0 && limit <= 200);
          return Promise.resolve(Response.json(messages));
        },
      ),
      fixtureMessagePolicy,
    );
    try {
      const revert = (await adapter.core.getSession("opcv1-source")).revert!;
      assertEquals(Reflect.get(revert, "boundaryID"), "msg_0000");
      assertEquals(
        Reflect.get(revert, "messageIDs"),
        messages.map((m) => m.info.id),
      );
      assertEquals(Object.hasOwn(revert, "messageCount"), false);
      assertEquals(Object.hasOwn(revert, "prompts"), false);
      messages.push({
        ...messages[1],
        info: { ...messages[1].info, id: "msg_later" },
      });
      assertEquals(
        (await adapter.core.getSession("opcv1-source")).revert,
        revert,
      );
      assertEquals(JSON.stringify(revert).includes("YWJj"), false);
      if (sql) assertEquals(pages, 0);
      if (mode === "foreign SQL") {
        assertEquals(revert.prompt?.input, boundaryText);
        assertEquals(pages, 1);
      }
    } finally {
      await adapter.core.stop();
    }
    if (bytes) assertEquals(await Deno.readFile(db), bytes);
  });
}
