// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  completedShellPredicateSql,
  completedShellTerminal,
  sessionShellTerminal,
} from "../completion-provenance.ts";

Deno.test("SQL and live shell completion require the same durable user-shell record", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE session_message(type TEXT,data TEXT)");
  try {
    for (
      const message of [
        { type: "shell", time: { completed: 200 } },
        { type: "shell", time: { completed: 0 } },
        { type: "shell", time: { completed: -1 } },
        { type: "shell", time: { completed: 2.5 } },
        { type: "shell", time: { completed: "200" } },
        { type: "shell", time: { completed: Number.MAX_SAFE_INTEGER + 1 } },
        { type: "shell" },
        { type: "synthetic", time: { completed: 200 } },
        { type: "assistant", time: { completed: 200 } },
      ]
    ) {
      db.exec("DELETE FROM session_message");
      db.prepare("INSERT INTO session_message VALUES(?,?)")
        .run(message.type, JSON.stringify(message));
      const sql = db.prepare(
        `SELECT json_extract(m.data,'$.time.completed') AS terminal FROM session_message m WHERE ${completedShellPredicateSql()}`,
      ).get()?.terminal;
      assertEquals(sql, completedShellTerminal(message));
      for (
        const type of ["session.message.created", "session.message.updated"]
      ) {
        assertEquals(
          sessionShellTerminal({
            type,
            created: 999,
            data: { sessionID: "ses_owner", message },
          }),
          completedShellTerminal(message),
        );
      }
    }
    assertEquals(
      completedShellTerminal({ type: "shell", time: { completed: 200 } }),
      200,
    );
    assertEquals(completedShellTerminal({ type: "shell" }), undefined);
  } finally {
    db.close();
  }
});

Deno.test("only session-owned shell endpoints mirror native durable shell messages", () => {
  const data = {
    sessionID: "ses_owner",
    id: "sh_a",
    shell: { id: "sh_a", status: "exited" },
  };
  assertEquals(
    sessionShellTerminal({ type: "session.shell.ended", created: 200, data }),
    200,
  );
  for (
    const type of [
      "shell.exited",
      "shell.deleted",
      "shell.created",
      "session.shell.started",
      "session.execution.succeeded",
    ]
  ) {
    assertEquals(sessionShellTerminal({ type, created: 200, data }), undefined);
  }
  assertEquals(
    sessionShellTerminal({ type: "session.shell.ended", data }),
    undefined,
  );
  assertEquals(
    sessionShellTerminal({
      type: "session.shell.ended",
      created: 200,
      data: { sessionID: "ses_owner" },
    }),
    undefined,
  );
  assertEquals(
    sessionShellTerminal({ type: "session.message.updated", data: {} }),
    undefined,
  );
});
