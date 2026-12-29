// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  AssistantMessage,
  ContextMessage,
  Message,
  UserMessage,
} from "@otk/protocol";
import { HeldTranscripts, heldTranscriptsMigrations, OtkDb } from "@otk/store";
import {
  activeHeldTurnAnchors,
  HeldTranscriptWindow,
  isHeldRowInActiveTurn,
  isTransientInboxMessage,
  retainsHeldOlderRow,
  sameMessageOrderKey,
  selectEvictableHeldIds,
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

function assistantTool(
  id: string,
  sourceOrder: number,
  output: string,
  status: "completed" | "running",
  replyTo?: string,
): AssistantMessage {
  return {
    id,
    sessionID: "tool-held",
    role: "assistant",
    ...(replyTo ? { replyTo } : {}),
    agent: "build",
    model: { provider: "p", model: "m" },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    sourceOrder,
    time: {
      created: sourceOrder,
      ...(status === "completed" ? { completed: sourceOrder + 1 } : {}),
    },
    parts: [{
      kind: "tool",
      id: `prt_${id}`,
      call: {
        tool: "bash",
        callID: `call_${id}`,
        status,
        command: "cat big.log",
        description: "Dump log",
        output,
        time: {
          start: sourceOrder,
          ...(status === "completed" ? { end: sourceOrder + 1 } : {}),
        },
      },
    }],
  };
}

Deno.test("2.407 sameMessageOrderKey detects order-key changes", () => {
  const base = user(1, 1);
  assertEquals(sameMessageOrderKey(base, { ...base, parts: [] }), true);
  assertEquals(sameMessageOrderKey(base, { ...base, sourceOrder: 2 }), false);
  assertEquals(
    sameMessageOrderKey(base, { ...base, time: { created: 99 } }),
    false,
  );
});

Deno.test("2.407 activeHeldTurnAnchors, isHeldRowInActiveTurn, and selectEvictableHeldIds retain full active-turn families", () => {
  const prompt = { ...user(1, 1), id: "u_active" };
  const replyRunning = assistantTool("a_run", 2, "x", "running", "u_active");
  const replyRelated = assistantTool(
    "a_done_same_turn",
    3,
    "y",
    "completed",
    "u_active",
  );
  const olderDone = assistantTool("a_old_done", 4, "z", "completed", "u_other");
  const newest = user(5, 5);

  const anchors = activeHeldTurnAnchors([
    prompt,
    replyRunning,
    replyRelated,
    olderDone,
    newest,
  ]);
  assertEquals([...anchors], ["u_active"]);
  assertEquals(isHeldRowInActiveTurn(prompt, anchors), true);
  assertEquals(isHeldRowInActiveTurn(replyRunning, anchors), true);
  assertEquals(isHeldRowInActiveTurn(replyRelated, anchors), true);
  assertEquals(isHeldRowInActiveTurn(olderDone, anchors), false);

  const rows = [prompt, replyRunning, replyRelated, olderDone, newest].map((
    msg,
  ) => ({ id: msg.id, body: JSON.stringify(msg) }));
  assertEquals(selectEvictableHeldIds(rows, 1), ["a_old_done"]);
});

Deno.test("2.407 HeldTranscriptWindow updates and appends messages incrementally without full-window read/replace and keeps tool bodies uncollapsed", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "tool-held" };
    const generation = window.directory.generation(key)!;
    window.newest(
      key,
      rawHeldPage({ items: [user(1, 1), user(2, 2)], older: null }),
      generation,
    );

    let fullReads = 0;
    let fullReplaces = 0;
    const origRead = store.read.bind(store);
    const origReplace = store.replace.bind(store);
    store.read = (k) => {
      fullReads++;
      return origRead(k);
    };
    store.replace = (...args) => {
      fullReplaces++;
      return origReplace(...args);
    };

    // 1. In-order append uses incremental upsert without reading/rewriting all rows.
    const big = "line\n".repeat(1200);
    const msg3 = assistantTool("acp:3:assistant", 3, big, "completed");
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: msg3 })!,
    );
    assertEquals(fullReads, 0);
    assertEquals(fullReplaces, 0);

    // 2. Updating an existing row with same order key stays incremental.
    const msg2Updated: UserMessage = {
      ...user(2, 2),
      parts: [{ kind: "text", id: "t2", blocks: [], synthetic: false }],
    };
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: msg2Updated })!,
    );
    assertEquals(fullReads, 0);
    assertEquals(fullReplaces, 0);

    // 3. existing=true miss does not scan or rewrite the window.
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: user(9, 9) })!,
      true,
    );
    assertEquals(fullReads, 0);
    assertEquals(fullReplaces, 0);

    // 4. message.remove deletes incrementally without full-window rewrite.
    window.content(
      key,
      rawHeldContent({ op: "message.remove", messageID: "acp:1:user" })!,
    );
    assertEquals(fullReads, 0);
    assertEquals(fullReplaces, 0);

    // Verify stored order and that tool body remains uncollapsed for offline session.part.
    const stored = origRead(key);
    assertEquals(stored.map((r) => r.id), ["acp:2:user", "acp:3:assistant"]);
    const persisted = JSON.parse(stored[1].body) as AssistantMessage;
    const part = persisted.parts[0];
    assert(part.kind === "tool" && part.call.tool === "bash");
    assertEquals(part.call.collapsed, undefined);
    assertEquals(part.call.output, big);

    // 5. Out-of-order insert falls back cleanly to maintain sorted order.
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: user(0, 0) })!,
    );
    assertEquals(fullReplaces, 1);
    assertEquals(origRead(key).map((r) => r.id), [
      "acp:0:user",
      "acp:2:user",
      "acp:3:assistant",
    ]);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("2.407 M4: an active turn exceeding 50 rows retains its user prompt and related rows across incremental upserts", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "tool-held" };

    // An earlier completed turn that SHOULD be evicted once >50 rows exist.
    const oldCompleted: UserMessage = { ...user(1, 1), id: "u_old_completed" };
    // The active turn's user prompt, non-terminal assistant, and related child rows.
    const activePrompt: UserMessage = { ...user(2, 2), id: "u_active_prompt" };
    const activeAssistant = assistantTool(
      "a_active_running",
      3,
      "running...",
      "running",
      "u_active_prompt",
    );
    const activeStep = assistantTool(
      "a_active_step_done",
      4,
      "step output",
      "completed",
      "u_active_prompt",
    );

    for (
      const msg of [oldCompleted, activePrompt, activeAssistant, activeStep]
    ) {
      window.content(
        key,
        rawHeldContent({ op: "message.upsert", message: msg })!,
      );
    }
    // Append 52 more completed rows in the same turn (pushing total well over 50).
    for (let i = 5; i <= 56; i++) {
      const step = assistantTool(
        `a_step_${String(i).padStart(2, "0")}`,
        i,
        `step ${i}`,
        "completed",
        "u_active_prompt",
      );
      window.content(
        key,
        rawHeldContent({ op: "message.upsert", message: step })!,
      );
    }

    const idsWhileRunning = window.messages(key).map((m) => m.id);
    assert(
      !idsWhileRunning.includes("u_old_completed"),
      "completed row outside newest 50 must be evicted",
    );
    assert(
      idsWhileRunning.includes("u_active_prompt"),
      "active turn user prompt must never be dropped while turn is in progress",
    );
    assert(
      idsWhileRunning.includes("a_active_running"),
      "in-progress assistant must stay retained",
    );
    assert(
      idsWhileRunning.includes("a_active_step_done"),
      "completed rows belonging to the active turn family must stay retained",
    );

    // Once the active assistant finishes, incremental update trims excess back to 50.
    const finished = assistantTool(
      "a_active_running",
      3,
      "done",
      "completed",
      "u_active_prompt",
    );
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: finished })!,
    );
    assertEquals(window.messages(key).length, 50);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("2.407: incremental upsert and remove use live directory generation across a missing-and-found cycle", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "missing-found" };
    const original: UserMessage = {
      ...user(1, 1),
      id: "msg_resilient",
      sessionID: key.sessionID,
    };
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: original })!,
    );
    assertEquals(window.messages(key).map((m) => m.id), ["msg_resilient"]);

    // Missing-and-found advances directory generation while leaving existing rows on gen 0.
    assertEquals(window.directory.missing(key), true);
    assertEquals(window.directory.generation(key), undefined);
    assertEquals(window.directory.found(key), true);
    assertEquals(window.directory.generation(key), 2);

    const updated: UserMessage = {
      ...original,
      parts: [{
        kind: "text",
        id: "t_after_found",
        blocks: [],
        synthetic: false,
      }],
    };
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: updated })!,
    );
    assertEquals(
      window.messages(key)[0]?.parts.map((p) => p.id),
      ["t_after_found"],
    );

    window.content(
      key,
      rawHeldContent({ op: "message.remove", messageID: "msg_resilient" })!,
    );
    assertEquals(window.messages(key), []);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("2.407: non-transient upsert replacing a legacy transient row with the same ID persists the new message", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "legacy-promote" };
    const generation = window.directory.generation(key)!;

    const legacyTransient: UserMessage = {
      ...user(1, 1),
      id: "msg_promoted",
      sessionID: key.sessionID,
      inbox: { delivery: "queue" },
      source: { kind: "harness/inbox" },
    };
    store.replace(
      key,
      [{
        id: legacyTransient.id,
        body: JSON.stringify(legacyTransient),
        inProgress: false,
      }],
      50,
      generation,
    );

    // With existing=true, the legacy transient row is cleaned without inserting a new row.
    const promoted: UserMessage = {
      ...user(1, 1),
      id: "msg_promoted",
      sessionID: key.sessionID,
      parts: [{ kind: "text", id: "t_promoted", blocks: [], synthetic: false }],
    };
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: promoted })!,
      true,
    );
    assertEquals(window.messages(key), []);

    // Re-seed legacy transient row, then send normal upsert (existing=false): must clean AND insert.
    store.replace(
      key,
      [{
        id: legacyTransient.id,
        body: JSON.stringify(legacyTransient),
        inProgress: false,
      }],
      50,
      generation,
    );
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: promoted })!,
    );
    assertEquals(window.messages(key).map((m) => m.id), ["msg_promoted"]);
    assertEquals(
      window.messages(key)[0]?.parts.map((p) => p.id),
      ["t_promoted"],
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("2.407: incremental append evicts legacy transient inbox rows before counting against the 50-row durable window", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const store = new HeldTranscripts(db);
    const window = new HeldTranscriptWindow(store);
    const key = { instanceID: "native", sessionID: "transient-window" };
    const generation = window.directory.generation(key)!;

    // Seed 49 durable rows plus 1 legacy transient inbox row (50 rows total).
    const durable49: UserMessage[] = Array.from({ length: 49 }, (_, i) => ({
      ...user(i + 1, i + 1),
      id: `msg_durable_${String(i + 1).padStart(2, "0")}`,
      sessionID: key.sessionID,
    }));
    const legacyTransient: UserMessage = {
      ...user(50, 50),
      id: "msg_legacy_transient",
      sessionID: key.sessionID,
      inbox: { delivery: "queue" },
      source: { kind: "harness/inbox" },
    };
    store.replace(
      key,
      [...durable49, legacyTransient].map((record) => ({
        id: record.id,
        body: JSON.stringify(record),
        inProgress: false,
      })),
      50,
      generation,
    );

    // Appending the 50th durable message must evict the legacy transient row
    // and retain all 50 durable rows.
    const durable50: UserMessage = {
      ...user(51, 51),
      id: "msg_durable_50",
      sessionID: key.sessionID,
    };
    window.content(
      key,
      rawHeldContent({ op: "message.upsert", message: durable50 })!,
    );

    const expected = [...durable49.map((m) => m.id), "msg_durable_50"];
    assertEquals(store.read(key).map((r) => r.id), expected);
    assertEquals(window.messages(key).map((m) => m.id), expected);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
