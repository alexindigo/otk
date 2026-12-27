// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ContextMessage, Message, UserMessage } from "@otk/protocol";
import { HeldTranscripts, heldTranscriptsMigrations, OtkDb } from "@otk/store";
import {
  HeldTranscriptWindow,
  isTransientInboxMessage,
  retainsHeldOlderRow,
} from "../../../core/features/held-transcripts.ts";
import {
  rawHeldContent,
  rawHeldPage,
} from "../../../core/held-transcript-input.ts";

function user(index: number, sourceOrder?: number): UserMessage {
  return {
    id: `acp:${index}:user`,
    sessionID: "ordered-held",
    role: "user",
    time: { created: 0 },
    ...(sourceOrder !== undefined && { sourceOrder }),
    parts: [],
  };
}

Deno.test("held-window retention uses the authority of the newest page", () => {
  const legacy = user(0);
  const ordered = user(32, 32);
  const pageIds = new Set([ordered.id]);
  assertEquals(retainsHeldOlderRow(legacy, ordered, pageIds), false);
  assertEquals(retainsHeldOlderRow(user(8, 8), ordered, pageIds), true);
  assertEquals(retainsHeldOlderRow(user(4, 40), ordered, pageIds), false);
  assertEquals(retainsHeldOlderRow(user(32), ordered, pageIds), false);
  assertEquals(retainsHeldOlderRow(legacy, user(32), pageIds), true);
  assertEquals(retainsHeldOlderRow(legacy, undefined, pageIds), true);
});

Deno.test("an ordered newest page evicts unordered held history", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const window = new HeldTranscriptWindow(new HeldTranscripts(db));
    const key = { instanceID: "native", sessionID: "ordered-held" };
    const generation = window.directory.generation(key)!;
    const older = [user(6, 6), user(10, 10)];
    const legacy = [user(0), user(8), ...older, user(32)];
    window.newest(key, rawHeldPage({ items: legacy, older: null }), generation);
    assertEquals(window.messages(key).length, legacy.length);

    const items = [
      user(32, 32),
      user(34, 34),
      user(36, 36),
      user(38, 38),
      user(40, 40),
    ];
    window.newest(key, rawHeldPage({ items, older: "32" }), generation);

    assertEquals(window.messages(key), [...older, ...items]);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("isTransientInboxMessage identifies queued user prompts and adapter inbox records", () => {
  const committed: UserMessage = user(1, 1);
  const queuedUser: UserMessage = {
    ...user(2, 2),
    inbox: { delivery: "queue" },
  };
  const steeredUser: UserMessage = {
    ...user(3, 3),
    inbox: { delivery: "steer" },
  };
  const inboxSourceOnly: ContextMessage = {
    id: "inb_compaction",
    sessionID: "ordered-held",
    role: "context",
    time: { created: 4 },
    source: { kind: "harness/inbox" },
    parts: [],
  };
  const normalSource: UserMessage = {
    ...user(5, 5),
    source: { kind: "harness/message" },
  };

  assertEquals(isTransientInboxMessage(committed), false);
  assertEquals(isTransientInboxMessage(normalSource), false);
  assertEquals(isTransientInboxMessage(queuedUser), true);
  assertEquals(isTransientInboxMessage(steeredUser), true);
  assertEquals(isTransientInboxMessage(inboxSourceOnly), true);
});

Deno.test("HeldTranscriptWindow never persists transient inbox rows and cleans pre-existing stale rows on read", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "inbox-held" };
    const generation = window.directory.generation(key)!;

    const committed: UserMessage = {
      ...user(1, 1),
      id: "msg_committed",
      sessionID: key.sessionID,
    };
    const queuedUser: UserMessage = {
      ...user(2, 2),
      id: "msg_queued",
      sessionID: key.sessionID,
      inbox: { delivery: "queue" },
      source: { kind: "harness/inbox" },
    };
    const queuedCompaction: ContextMessage = {
      id: "msg_inbox_source",
      sessionID: key.sessionID,
      role: "context",
      time: { created: 3 },
      source: { kind: "harness/inbox" },
      parts: [],
    };

    // Upsert path rejects transient inbox messages before reaching storage.
    assertEquals(
      rawHeldContent({ op: "message.upsert", message: queuedUser }),
      undefined,
    );
    assertEquals(
      rawHeldContent({ op: "message.upsert", message: queuedCompaction }),
      undefined,
    );

    // Newest page write filters out transient inbox rows.
    window.newest(
      key,
      rawHeldPage({
        items: [committed, queuedUser, queuedCompaction],
        older: null,
      }),
      generation,
    );
    const rawIds = () =>
      (db.connection.prepare(
        `SELECT message_id FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ? ORDER BY ordinal`,
      ).all(key.instanceID, key.sessionID) as { message_id: string }[])
        .map((row) => row.message_id);
    assertEquals(window.messages(key).map((m) => m.id), ["msg_committed"]);
    assertEquals(rawIds(), ["msg_committed"]);

    // Committed upsert still persists while transient upsert is ignored.
    const committed2: UserMessage = {
      ...user(4, 4),
      id: "msg_committed_2",
      sessionID: key.sessionID,
    };
    const contentOp = rawHeldContent({
      op: "message.upsert",
      message: committed2,
    })!;
    window.content(key, contentOp);
    assertEquals(rawIds(), ["msg_committed", "msg_committed_2"]);

    // Pre-existing stale inbox rows in SQLite are filtered out AND purged on read.
    const legacyRows: Message[] = [
      committed,
      queuedUser,
      queuedCompaction,
      committed2,
    ];
    store.replace(
      key,
      legacyRows.map((record) => ({
        id: record.id,
        body: JSON.stringify(record),
        inProgress: false,
      })),
      50,
      generation,
    );
    assertEquals(rawIds(), [
      "msg_committed",
      "msg_queued",
      "msg_inbox_source",
      "msg_committed_2",
    ]);

    assertEquals(window.messages(key).map((m) => m.id), [
      "msg_committed",
      "msg_committed_2",
    ]);
    assertEquals(rawIds(), ["msg_committed", "msg_committed_2"]);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
