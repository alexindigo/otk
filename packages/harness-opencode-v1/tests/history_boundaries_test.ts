// SPDX-License-Identifier: LGPL-3.0-only
import { diagnosticsLog } from "../../../core/diagnostics-log.ts";
import { test } from "../../../tests/support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { History } from "../history.ts";
import { NativeRequestFailure } from "../client.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { CatalogExecutor } from "../catalog-executor.ts";
const captured = fromFileUrl(
  new URL(
    "../../../tests/fixtures/opencode1/history-1.18.34-v4.db",
    import.meta.url,
  ),
);
test("async history reads settle across close and unavailable attachments reject rather than throw", async () => {
  const reader = new History(captured, cfg().attachments);
  const listing = reader.listHistory();
  const attachment = reader.attachment({
    messageID: "missing",
    partID: "missing",
  });
  assert(listing instanceof Promise);
  assert(attachment instanceof Promise);
  reader.close();
  assert((await listing).some((row) => row.input === "history first"));
  const failure = await assertRejects(
    () => attachment,
    NativeRequestFailure,
  );
  assertEquals(failure.outcome, "rejected");
  assertEquals(failure.failure.code, "attachment.unreadable");
});
test("actual history shell lookup uses the native message session/time index", async () => {
  const statements: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  const reader = new History(captured, cfg().attachments);
  try {
    DatabaseSync.prototype.prepare = function (sql: string) {
      statements.push(sql);
      return prepare.call(this, sql);
    };
    assert((await reader.listHistory()).some((row) => row.mode === "shell"));
  } finally {
    reader.close();
    DatabaseSync.prototype.prepare = prepare;
  }
  const sql = statements.find((sql) => sql.includes("JOIN part p"));
  assert(sql);
  const db = new DatabaseSync(captured, { readOnly: true });
  try {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(
      JSON.stringify([{
        id: "message",
        session_id: "session",
        time_created: 0,
      }]),
    ).map((row) => String(row.detail)).join("\n");
    console.info("History shell query plan:", plan);
    assert(
      /SEARCH a USING INDEX/.test(plan),
      "History shell lookup scans the message table",
    );
    assert(
      plan.includes("session_id=?") && plan.includes("time_created>?") &&
        plan.includes("time_created<?"),
      "History shell lookup is not session/time bounded",
    );
  } finally {
    db.close();
  }
});

test("hosted history fallback rejects a foreign file before projecting native prompt bodies", async function testHistoryFallbackAuthority() {
  const settings = cfg();
  settings.harness.db = captured;
  const db = new DatabaseSync(captured, { readOnly: true });
  const row = db.prepare("SELECT id,directory FROM session LIMIT 1").get()!;
  db.close();
  let directory = "/foreign";
  const executor = new CatalogExecutor(
    {
      ...settings,
      context: {
        admission: {
          acquire() {
            return Promise.resolve({ release() {} });
          },
        },
      },
    },
    settings.digest,
    1,
    1,
    function nativeInventory(input) {
      const url = new URL(String(input));
      assertEquals(url.pathname, "/experimental/session");
      assertEquals(url.searchParams.get("limit"), "1");
      return Promise.resolve(Response.json([{ id: row.id, directory }]));
    },
  );
  function listHistory() {
    return executor.read("history.list", {}, {
      owner: "history-fallback",
      priority: "user",
    });
  }
  try {
    await assertRejects(
      listHistory,
      Error,
      "Provider history database is unavailable",
    );
    directory = String(row.directory);
    assert(
      (await listHistory()).some((entry) => entry.input === "history first"),
    );
  } finally {
    await executor.stop();
  }
});

async function database() {
  const path = join(await fixture(), "history.db");
  await Deno.copyFile(captured, path);
  const db = new DatabaseSync(path);
  const session = String(
    db.prepare("SELECT id FROM session LIMIT 1").get()!.id,
  );
  const time = Date.now();
  const message = (id: string, data: unknown, at = time) =>
    db.prepare(
      "INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?)",
    ).run(id, session, at, at, JSON.stringify(data));
  const part = (id: string, owner: string, data: unknown) =>
    db.prepare(
      "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
    ).run(id, owner, session, time, time, JSON.stringify(data));
  return { path, db, message, part, session, time };
}
test("history list returns attachment metadata with no base64 or data URL bytes", async () => {
  const reader = new History(captured, cfg().attachments);
  try {
    const entries = await reader.listHistory();
    assert(
      entries.some((row) => row.parts.some((part) => part.kind === "file")),
    );
    assertEquals(JSON.stringify(entries).includes("dataBase64"), false);
    assertEquals(JSON.stringify(entries).includes("data:image"), false);
    const attachment = entries.flatMap((row) => row.parts).find((part) =>
      part.kind === "file" && part.source === "history"
    );
    assert(attachment?.kind === "file" && attachment.source === "history");
    const fetched = await reader.attachment(attachment);
    assertEquals(fetched.mime, attachment.mime);
    assertEquals(fetched.name, attachment.name);
    assertEquals(atob(fetched.dataBase64).length, attachment.size);
    assert(fetched.dataBase64.length > 0);
  } finally {
    reader.close();
  }
});
for (const malformed of ["url", "json"] as const) {
  test(`history skips one malformed ${malformed} row and keeps valid history`, async () => {
    const f = await database();
    f.message("msg_malformed", { role: "user" });
    f.part("prt_bad", "msg_malformed", {
      type: "file",
      url: "not a valid url",
      mime: "text/plain",
    });
    if (malformed === "json") {
      f.db.prepare("UPDATE part SET data=? WHERE id=?").run("{bad", "prt_bad");
    }
    f.db.close();
    const reader = new History(
      f.path,
      cfg().attachments,
      diagnosticsLog("info"),
    );
    const warn = console.warn, warnings: string[] = [];
    try {
      console.warn = (...values: unknown[]) => {
        warnings.push(values.join(" "));
        warn(...values);
      };
      assert(
        (await reader.listHistory()).some((row) =>
          row.input === "history first"
        ),
        "One malformed row erased every valid prompt",
      );
      assert(
        (await reader.listHistory()).some((row) =>
          row.input === "history first"
        ),
      );
      assertEquals(
        warnings.filter((line) => line.includes("msg_malformed")).length,
        1,
      );
    } finally {
      reader.close();
      console.warn = warn;
    }
  });
}
