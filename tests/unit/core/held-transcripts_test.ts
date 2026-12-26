// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { UserMessage } from "@otk/protocol";
import { HeldTranscripts, heldTranscriptsMigrations, OtkDb } from "@otk/store";
import {
  HeldTranscriptWindow,
  retainsHeldOlderRow,
} from "../../../core/features/held-transcripts.ts";
import { rawHeldPage } from "../../../core/held-transcript-input.ts";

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
