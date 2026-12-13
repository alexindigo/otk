// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, Files } from "@otk/contract";
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readNativeTranscriptPosition } from "../native-transcript-position.ts";

const path = "/native/service.db";
const sessionID = "opcv2-ses_target";

function mapped(file: string): Files {
  return {
    local(input, { signal }) {
      signal.throwIfAborted();
      assertEquals(input.path, path);
      return Promise.resolve({ path: file });
    },
    shared: () => Promise.reject(new Error("Unexpected storage lookup")),
  };
}

Deno.test("native transcript position is session-scoped and selects the latest or exact message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "native.db");
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE session_message (session_id TEXT, id TEXT, seq INTEGER);
        CREATE INDEX session_sequence ON session_message(session_id, seq);
        CREATE INDEX session_message_id ON session_message(session_id, id);
        INSERT INTO session_message VALUES
          ('ses_target', 'msg_z', 2), ('ses_target', 'msg_a', 7),
          ('ses_other', 'msg_z', 39), ('ses_other', 'msg_foreign', 42);
      `);
    } finally {
      db.close();
    }
    const source = { path, files: mapped(file) };
    const { signal } = new AbortController();
    const read = (messageID?: string) =>
      readNativeTranscriptPosition(source, { sessionID, messageID }, signal);
    assertEquals(await read(), 7);
    assertEquals(await read("msg_z"), 2);
    assertEquals(await read("msg_foreign"), undefined);
    assertEquals(await read(""), undefined);
    assertEquals(
      await readNativeTranscriptPosition(source, {
        sessionID: "opcv2-ses_missing",
      }, signal),
      undefined,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("native transcript position releases foreground admission on read error and abort", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const missing = join(dir, "missing.db");
    const source = { path, files: mapped(missing) };
    const controller = new AbortController();
    let acquired = 0, released = 0;
    let cancel = false;
    const admission: Admission = {
      acquire(input, { signal }) {
        assertEquals(input.lane, "foreground");
        assertEquals(signal, controller.signal);
        acquired++;
        if (cancel) controller.abort();
        return Promise.resolve({ release: () => released++ });
      },
    };
    const read = () =>
      readNativeTranscriptPosition({ ...source, admission }, {
        sessionID,
      }, controller.signal);
    await assertRejects(read, Error);
    assertEquals([acquired, released], [1, 1]);
    await assertRejects(() => Deno.stat(missing), Deno.errors.NotFound);

    cancel = true;
    await assertRejects(read, DOMException, "aborted");
    assertEquals([acquired, released], [2, 2]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
