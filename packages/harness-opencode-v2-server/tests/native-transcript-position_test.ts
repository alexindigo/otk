// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, Files } from "@otk/contract";
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  readNativeTranscriptHead,
  readNativeTranscriptPosition,
} from "../native-transcript-position.ts";

const path = "/native/service.db";
const sessionID = "opcv2-ses_target";

function mapped(file: string, expectedSignal?: AbortSignal): Files {
  return {
    local(input, { signal }) {
      signal.throwIfAborted();
      if (expectedSignal) assertEquals(signal, expectedSignal);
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

Deno.test("native head scopes end and point probes to an exact session and cutoff", async () => {
  const dir = await Deno.makeTempDir();
  const file = join(dir, "native.db");
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE session_message(id TEXT, session_id TEXT, seq INTEGER, time_updated INTEGER);
      CREATE INDEX session_sequence ON session_message(session_id, seq);
      CREATE INDEX session_message_id ON session_message(session_id, id);
      INSERT INTO session_message VALUES
        ('a', 'ses_target', 10, 100), ('b', 'ses_target', 20, 200),
        ('a', 'ses_other', 90, 800), ('other', 'ses_other', 100, 900);
    `);
    const source = { path, files: mapped(file) };
    const { signal } = new AbortController();
    const read = (cutoff?: string, messageID?: string) =>
      readNativeTranscriptHead(
        source,
        { sessionID, cutoff, messageID },
        signal,
      );
    assertEquals(await read(), { id: "b", seq: 20, updated: 200 });
    assertEquals(await read("b"), { id: "a", seq: 10, updated: 100 });
    assertEquals(await read(undefined, "a"), {
      id: "a",
      seq: 10,
      updated: 100,
    });
    assertEquals(await read("b", "a"), { id: "a", seq: 10, updated: 100 });
    assertEquals(await read("a"), null);
    assertEquals(await read("a", "b"), null);
    assertEquals(await read("b", "b"), null);
    assertEquals(await read(undefined, "other"), null);
    assertEquals(await read(undefined, ""), null);
    for (const cutoff of ["missing", "other", ""]) {
      assertEquals(await read(cutoff), null);
      assertEquals(await read(cutoff, "a"), null);
    }
    db.exec("UPDATE session_message SET time_updated=201 WHERE id='b'");
    assertEquals(await read(), { id: "b", seq: 20, updated: 201 });
    db.exec(
      "UPDATE session_message SET time_updated=101 WHERE session_id='ses_target' AND id='a'",
    );
    assertEquals(await read("b", "a"), { id: "a", seq: 10, updated: 101 });
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("native head distinguishes unavailable storage, SQL failure and cancellation", async () => {
  const dir = await Deno.makeTempDir();
  const file = join(dir, "native.db");
  const missing = join(dir, "missing.db");
  const db = new DatabaseSync(file);
  try {
    const controller = new AbortController();
    const { signal } = controller;
    let acquired = 0, released = 0;
    let cancelOnRelease = false;
    const errors: unknown[] = [];
    const admission: Admission = {
      acquire(input, call) {
        assertEquals(input.lane, "foreground");
        assertEquals(call.signal, signal);
        acquired++;
        return Promise.resolve({
          release() {
            released++;
            if (cancelOnRelease) controller.abort();
          },
        });
      },
    };
    const read = (mappedFile: string) =>
      readNativeTranscriptHead(
        {
          path,
          files: mapped(mappedFile, signal),
          admission,
        },
        { sessionID },
        signal,
        (error) => errors.push(error),
      );

    assertEquals(await read(missing), null);
    assertEquals([acquired, released, errors.length], [1, 1, 1]);
    await assertRejects(() => Deno.stat(missing), Deno.errors.NotFound);
    await assertRejects(() => read(file), Error, "no such table");
    assertEquals([acquired, released, errors.length], [2, 2, 1]);

    db.exec(
      "CREATE TABLE session_message(id TEXT, session_id TEXT, seq INTEGER, time_updated INTEGER)",
    );
    assertEquals(await read(file), null);
    assertEquals([acquired, released, errors.length], [3, 3, 1]);
    cancelOnRelease = true;
    await assertRejects(() => read(file), DOMException, "aborted");
    assertEquals([acquired, released, errors.length], [4, 4, 1]);
    await assertRejects(() => read(file), DOMException, "aborted");
    assertEquals([acquired, released, errors.length], [4, 4, 1]);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("native transcript head supports schemas without session_message.time_updated", async () => {
  const dir = await Deno.makeTempDir();
  const file = join(dir, "native.db");
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER);
      INSERT INTO session_message VALUES
        ('msg_1', 'ses_target', 1),
        ('msg_2', 'ses_target', 2),
        ('msg_3', 'ses_target', 3);
    `);
    const source = { path, files: mapped(file) };
    const { signal } = new AbortController();
    assertEquals(
      await readNativeTranscriptHead(source, { sessionID }, signal),
      { id: "msg_3", seq: 3 },
    );
    assertEquals(
      await readNativeTranscriptHead(
        source,
        { sessionID, cutoff: "msg_3" },
        signal,
      ),
      { id: "msg_2", seq: 2 },
    );
    assertEquals(
      await readNativeTranscriptHead(
        source,
        { sessionID, messageID: "msg_2" },
        signal,
      ),
      { id: "msg_2", seq: 2 },
    );
    assertEquals(
      await readNativeTranscriptHead(
        source,
        { sessionID, messageID: "msg_1", cutoff: "msg_2" },
        signal,
      ),
      { id: "msg_1", seq: 1 },
    );
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
