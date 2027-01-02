// SPDX-License-Identifier: LGPL-3.0-only
import {
  testPublication,
} from "../../../tests/support/transcript-publication.ts";
import { legacyTranscriptFixture } from "./legacy-transcript-fixture.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { observeTranscript } from "../../../tests/support/transcript-observation.ts";
import type { MessagePolicy } from "../native-policies.ts";
import type { NativeReadLane } from "../read-admission.ts";
import type { V2Client } from "../client.ts";
import { mapMessage } from "../map.ts";
import {
  nativeCursor,
  nativeForwardCursor,
  type NativeMessage,
} from "../messages.ts";
import { factsFrom, scalarMessage } from "../transcript-reads.ts";
import { readNativeTranscriptHead } from "../native-transcript-position.ts";
import { requestFailureFacts } from "../request-failure.ts";
import { shouldSkipUnchangedHistoryPoint } from "../transcript.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

const sessionID = "opcv2-ses_history";

Deno.test("shouldSkipUnchangedHistoryPoint preserves forced repairs, targets, deferred points and scalar completeness", () => {
  const witness = { id: "anchor", seq: 2, updated: 100 };
  const base = {
    point: "anchor",
    witness,
    current: witness,
    explicitTarget: false,
    deferred: false,
    forced: false,
    fromCheckpoint: false,
  };
  for (const fromCheckpoint of [false, true]) {
    for (const forced of [false, true]) {
      for (const explicitTarget of [false, true]) {
        for (const deferred of [false, true]) {
          assertEquals(
            shouldSkipUnchangedHistoryPoint({
              ...base,
              fromCheckpoint,
              forced,
              explicitTarget,
              deferred,
            }),
            fromCheckpoint || !(forced || explicitTarget || deferred),
          );
        }
      }
    }
  }
  for (
    const current of [
      undefined,
      { id: "other", seq: 2, updated: 100 },
      { id: "anchor", updated: 100 },
      { id: "anchor", seq: 2 },
      { id: "anchor", seq: 3, updated: 100 },
      { id: "anchor", seq: 2, updated: 101 },
    ]
  ) {
    assertEquals(shouldSkipUnchangedHistoryPoint({ ...base, current }), false);
    assertEquals(
      shouldSkipUnchangedHistoryPoint({ ...base, witness: current }),
      false,
    );
  }
});
const policy: MessagePolicy = {
  bridgepages: 4,
  prefetchms: 1000,
  prefetchbytes: 1048576,
  coolms: 1000,
  preloadms: 1000,
  concurrency: 2,
  replayops: 128,
  replaybytes: 1048576,
  recoveryconcurrency: 2,
  recoverypending: 32,
  retryms: 1000,
};
const prompt = (id: string, created: number): NativeMessage => ({
  id,
  type: "user",
  text: id,
  time: { created },
});
const reply = (id: string, created: number): NativeMessage => ({
  id,
  type: "assistant",
  agent: "build",
  model: { id: "model", providerID: "test" },
  content: [{ type: "text", text: "reply after compaction" }],
  time: { created, completed: created + 1 },
});
function fakeHistory(retryms = 1000) {
  const rows: NativeMessage[] = [prompt("before", 1)];
  const failure: { next?: Error } = {};
  const diagnostics: unknown[] = [];
  const gets: string[] = [];
  const getLanes: (NativeReadLane | undefined)[] = [];
  const { projection, content } = observeTranscript();
  const reads: { limit: number; cursor?: string; lane?: NativeReadLane }[] = [];
  const session = {
    id: "ses_history",
    projectID: "project",
    location: { directory: "/project" },
    time: { created: 1, updated: 1 },
  };
  function historyPage(
    input: { limit: number; cursor?: string },
    lane?: NativeReadLane,
  ) {
    reads.push({ ...input, lane });
    const cursor = input.cursor
      ? JSON.parse(atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")))
      : undefined;
    const at = cursor ? rows.findIndex((r) => r.id === cursor.id) : rows.length;
    const page = cursor?.order === "asc"
      ? rows.slice(at + 1, at + 1 + input.limit)
      : rows.slice(Math.max(0, at - input.limit), at).reverse();
    return {
      data: structuredClone(page),
      cursor: {
        next: page.length === input.limit
          ? (cursor?.order === "asc"
            ? nativeForwardCursor(page.at(-1)!.id)
            : nativeCursor(page.at(-1)!.id))
          : undefined,
      },
    };
  }
  const client = {
    service: { version: "2.2.6" },
    failureFacts: requestFailureFacts,
    read: <T>(
      run: (api: unknown) => Promise<T>,
      _signal?: AbortSignal,
      lane?: NativeReadLane,
    ) =>
      run({
        session: {
          get: () => Promise.resolve(session),
          inbox: { list: () => Promise.resolve([]) },
          message: {
            get: ({ messageID }: { messageID: string }) => {
              gets.push(messageID);
              getLanes.push(lane);
              return failure.next
                ? (() => {
                  const error = failure.next;
                  failure.next = undefined;
                  return Promise.reject(error);
                })()
                : Promise.resolve(
                  structuredClone(rows.find((r) => r.id === messageID)),
                );
            },
          },
        },
        message: {
          list: (input: Parameters<typeof historyPage>[0]) =>
            Promise.resolve(historyPage(input, lane)),
        },
      }),
  } as unknown as V2Client;
  const publication = testPublication();
  const options = {
    publication,
    client: () => client,
    policy: { ...policy, retryms },
    facts: (input) =>
      Promise.resolve(
        factsFrom(
          rows.map((r, i) => scalarMessage(r, i + 1)),
          input.messages,
          input.cutoff,
        ),
      ),
    content,
    diagnostic: (error) => {
      diagnostics.push(error);
    },
    invalidated() {},
  } satisfies Parameters<typeof legacyTranscriptFixture>[0];
  return {
    options,
    rows,
    projection,
    reads,
    gets,
    failure,
    diagnostics,
    session,
    historyPage,
    getLanes,
  };
}

function fixture(retryms = 1000) {
  const { options, ...fake } = fakeHistory(retryms);
  const transcript = legacyTranscriptFixture(options);
  transcript.subscriptions(sessionID, 1);
  return { ...fake, transcript };
}

async function hostedHistory() {
  const { options, ...fake } = fakeHistory();
  const { host } = await hostedTranscript(
    function readNativeHistory(path, query) {
      const base = "/api/session/ses_history";
      if (path === base) return Response.json({ data: fake.session });
      if (path === `${base}/inbox`) return Response.json({ data: [] });
      if (path === `${base}/message`) {
        return Response.json(fake.historyPage({
          limit: Number(query.get("limit")),
          cursor: query.get("cursor") ?? undefined,
        }));
      }
      if (path.startsWith(`${base}/message/`)) {
        const id = path.slice(`${base}/message/`.length);
        fake.gets.push(id);
        const data = fake.rows.find((row) => row.id === id);
        return data
          ? Response.json({ data })
          : Response.json({ _tag: "MessageNotFoundError" }, { status: 404 });
      }
    },
    {
      content: options.content,
    },
    options.policy,
    options.publication,
  );
  const transcript = host.native.transcript;
  transcript.options.facts = options.facts;
  host.core.subscriptions(sessionID, 1);
  return {
    ...fake,
    transcript,
    core: host.core,
    publication: options.publication,
  };
}

function useHead(
  x: ReturnType<typeof fixture>,
  head: () => { id: string; seq: number; updated: number },
) {
  x.transcript.options.head = () => Promise.resolve(head());
}

for (const mode of ["normal", "forced", "targeted", "mutated"] as const) {
  Deno.test(`history anchor ${mode}: only normal unchanged scans skip old idle publication`, async () => {
    const x = fixture();
    x.rows.push({
      id: "msg_idle_old",
      type: "idle",
      outcome: "succeeded",
      time: { created: 2 },
    });
    let updated = 100;
    x.transcript.options.head = ({ messageID }) => {
      const row = messageID
        ? x.rows.find((row) => row.id === messageID)!
        : x.rows.at(-1)!;
      return Promise.resolve({
        id: row.id,
        seq: x.rows.indexOf(row) + 1,
        updated: row.id === "msg_idle_old" ? updated : 200,
      });
    };
    try {
      x.projection.reset((await x.transcript.page(sessionID)).items);
      await x.transcript.check(sessionID);
      x.gets.length = 0;
      const capture = x.transcript.replay.capture(sessionID);
      x.rows.push(prompt("msg_prompt_new", 3));
      if (mode === "mutated") updated++;
      if (mode === "forced" || mode === "targeted") {
        await x.transcript.event({
          type: "session.message.content.updated",
          data: {
            sessionID: "ses_history",
            ...(mode === "targeted" ? { messageID: "msg_idle_old" } : {}),
          },
        });
      }
      await x.transcript.check(sessionID);
      assertEquals(x.gets.includes("msg_idle_old"), mode !== "normal");
      assert(x.projection.state.messageIDs.includes("msg_prompt_new"));
      const delta = capture.seal();
      capture.release();
      assertEquals(
        delta.events.some(({ event }) =>
          event.op === "message.upsert" && event.message.id === "msg_idle_old"
        ),
        mode !== "normal",
      );
    } finally {
      await x.transcript.stop();
    }
  });
}

test("native head is a keyed scalar witness and respects a staged boundary", async function witness() {
  const path = `${await tempDir("v2-history-witness-")}/native.db`;
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE session_message(id TEXT,session_id TEXT,seq INTEGER,time_updated INTEGER)",
    );
    const insert = db.prepare("INSERT INTO session_message VALUES(?,?,?,?)");
    insert.run("a", "ses_history", 10, 100);
    insert.run("b", "ses_history", 20, 200);
    insert.run("other", "ses_other", 100, 900);
    const source = {
      path,
      files: {
        local: () => Promise.resolve({ path }),
        shared: () => Promise.reject(new Error("Unexpected storage lookup")),
      },
    };
    const { signal } = new AbortController();
    const head = (cutoff?: string) =>
      readNativeTranscriptHead(source, { sessionID, cutoff }, signal);
    assertEquals(await head(), { id: "b", seq: 20, updated: 200 });
    assertEquals(await head("b"), {
      id: "a",
      seq: 10,
      updated: 100,
    });
    db.prepare("UPDATE session_message SET time_updated=201 WHERE id='b'")
      .run();
    assertEquals(await head(), { id: "b", seq: 20, updated: 201 });
  } finally {
    db.close();
  }
});
test("native history repairs a missed compaction, prompt and reply without a live event", async function repairHistory() {
  const x = await hostedHistory();
  try {
    x.projection.reset((await x.core.listMessages(sessionID, {})).items);
    x.rows.push(
      {
        id: "compact",
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "summary",
        time: { created: 2 },
      },
      prompt("Pickup context", 3),
      reply("after", 4),
    );
    await x.transcript.check(sessionID);
    assertEquals(x.projection.state.messageIDs, [
      "before",
      "compact",
      "Pickup context",
      "after",
    ]);
    const marker = x.projection.state.messagesByID.compact.parts[0];
    assert(
      marker.kind === "external" && marker.activity?.layout === "boundary",
    );
    assert(marker.activity.title.startsWith("Context compacted"));
    assertEquals(x.projection.state.messagesByID.after.role, "assistant");
    assert(x.reads.some((r) => r.cursor === nativeForwardCursor("before")));
    const count = x.reads.length;
    await x.transcript.check(sessionID);
    assertEquals(
      x.reads.length,
      count + 1,
      "An unchanged native head costs only one bounded probe",
    );
  } finally {
    await x.core.stop();
  }
});

Deno.test("V2 Transcript.check uses background for native head, point, forward and facts fallbacks", async () => {
  const x = fixture();
  // Without SQL or a synthetic facts provider, check must read native pages.
  x.transcript.options.facts = undefined;
  x.rows.push(reply("acquired", 2));
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.check(sessionID);
    x.reads.length = x.gets.length = x.getLanes.length = 0;

    x.rows.push(prompt("append", 3));
    await x.transcript.event({
      type: "session.message.content.updated",
      data: { sessionID: "ses_history", messageID: "acquired", content: [] },
    });
    await x.transcript.check(sessionID);

    assertEquals(x.gets, ["acquired"]);
    assertEquals(x.getLanes, ["background"]);
    assert(x.reads.some((read) => read.limit === 1), "native head fallback");
    assert(
      x.reads.some((read) => read.cursor === nativeForwardCursor("acquired")),
      "bounded forward scan",
    );
    assert(
      x.reads.some((read) => !read.cursor && read.limit > 1),
      "native facts fallback",
    );
    assert(x.reads.every((read) => read.lane === "background"));
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("V2 direct exact and page reads retain their interactive and bulk defaults", async () => {
  const x = fixture();
  try {
    const signal = new AbortController().signal;
    await x.transcript.reader.exact(sessionID, "before", signal);
    await x.transcript.reader.page(sessionID, 10, undefined, signal);
    await x.transcript.reader.page(
      sessionID,
      10,
      undefined,
      signal,
      undefined,
      "foreground",
    );
    assertEquals(x.getLanes, ["interactive"]);
    assertEquals(x.reads.map((read) => read.lane), ["bulk", "interactive"]);
  } finally {
    await x.transcript.stop();
  }
});

test("initial page owns repair demand while its native boundary is still held", async function heldPage() {
  const x = await hostedHistory(),
    entered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const page = x.transcript.reader.page.bind(x.transcript.reader);
  x.transcript.reader.page = async (...args) => {
    if (args[1] === 10) {
      entered.resolve();
      await gate.promise;
    }
    return await page(...args);
  };
  // Keep the read joined even if the clock assertion fails while it is held.
  const reading = x.core.listMessages(sessionID, {}).then(
    function read(page) {
      return { page } as const;
    },
    function rejected(error) {
      return { error } as const;
    },
  );
  try {
    await entered.promise;
    const clock = x.publication.replay.clock(sessionID);
    x.rows.push(prompt("during-page", 2));
    await x.transcript.event({
      type: "session.message.content.updated",
      data: { sessionID: "ses_history", messageID: "during-page" },
    });
    assertEquals(
      x.publication.replay.clock(sessionID),
      clock,
      "Repair must join the held boundary, not invalidate it with stream.reconcile",
    );
    gate.resolve();
    const result = await reading;
    if ("error" in result) throw result.error;
    x.projection.reset(result.page.items);
    await x.transcript.check(sessionID);
    assertEquals(x.projection.state.messageIDs, ["before", "during-page"]);
    assertEquals(x.reads.filter((read) => read.limit === 10).length, 1);
  } finally {
    gate.resolve();
    await reading;
    await x.core.stop();
  }
});

Deno.test("fine recovery alone owns point checkpoints even when history observes the same head", async () => {
  const x = fixture();
  x.rows.splice(0, 1, { ...reply("recovering", 1), time: { created: 1 } });
  try {
    await x.transcript.page(sessionID);
    x.failure.next = new Error("Checkpoint unavailable");
    x.transcript.recovery.touch(sessionID, "recovering", "text");
    while (!x.diagnostics.length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(x.gets, ["recovering"]);
    // Production borrows a scalar SQL head, not the API's already-read body.
    useHead(x, () => ({ id: "recovering", seq: 1, updated: 1 }));
    await x.transcript.check(sessionID);
    assertEquals(
      x.gets,
      ["recovering"],
      "History cannot silently retry the failed checkpoint",
    );
    assertEquals(
      x.transcript.recovery.snapshot(sessionID)[0].state,
      "unavailable",
    );
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("completed fine recovery cannot hide a later changed native-head witness", async () => {
  const x = fixture();
  x.rows.splice(0, 1, reply("recovered", 1));
  let updated = 1;
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    useHead(x, () => ({ id: "recovered", seq: 1, updated }));
    x.transcript.recovery.touch(sessionID, "recovered", "text");
    x.transcript.recovery.terminal(sessionID, "recovered");
    while (x.transcript.recovery.snapshot(sessionID).length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await x.transcript.check(sessionID);
    const reads = x.gets.length;
    assertEquals(
      reads,
      1,
      "The recovered checkpoint already covers this native witness",
    );
    const changed = reply("recovered", 1);
    assert(changed.type === "assistant");
    changed.content = [{
      type: "text",
      text: "Changed after the recovered checkpoint",
    }];
    x.rows[0] = changed;
    updated = 2;
    await x.transcript.check(sessionID);
    assertEquals(x.gets.length, reads + 1);
    assert(
      JSON.stringify(x.projection.messages()).includes(
        "Changed after the recovered checkpoint",
      ),
    );
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("history revisits an omitted forward row when fine recovery releases it at the same native head", async () => {
  const x = fixture(),
    entered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const get = x.transcript.reader.get.bind(x.transcript.reader);
  x.transcript.reader.get = async (session, message, signal) => {
    if (message === "omitted" && x.transcript.recovery.owns(session, message)) {
      entered.resolve();
      await gate.promise;
      signal?.throwIfAborted();
    }
    return await get(session, message, signal);
  };
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    x.rows.push(reply("omitted", 2), reply("new-head", 3));
    useHead(x, () => ({ id: "new-head", seq: 3, updated: 3 }));
    x.transcript.recovery.touch(sessionID, "omitted", "text");
    await entered.promise;
    await x.transcript.check(sessionID);
    assertEquals(x.projection.state.messageIDs, ["before", "new-head"]);
    // Relinquishing the point checkpoint does not prove the full body was
    // published (e.g. the missing part was individually restored).
    x.transcript.recovery.part("omitted", "text", sessionID);
    gate.resolve();
    await x.transcript.check(sessionID);
    assertEquals(x.projection.state.messageIDs, [
      "before",
      "omitted",
      "new-head",
    ]);
  } finally {
    gate.resolve();
    await x.transcript.stop();
  }
});

Deno.test("an advancing native head reuses the exact recovered anchor", async () => {
  const x = fixture();
  x.rows.splice(0, 1, reply("recovered", 1));
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    x.rows.push(reply("next", 2));
    x.transcript.options.head = ({ messageID }) =>
      Promise.resolve(
        messageID === "recovered"
          ? { id: "recovered", seq: 1, updated: 1 }
          : { id: "next", seq: 2, updated: 2 },
      );
    x.transcript.recovery.touch(sessionID, "recovered", "text");
    x.transcript.recovery.terminal(sessionID, "recovered");
    while (x.transcript.recovery.snapshot(sessionID).length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await x.transcript.check(sessionID);
    assertEquals(x.gets, ["recovered"]);
    assertEquals(x.projection.state.messageIDs, ["recovered", "next"]);
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("history rechecks an edited recovered anchor with background facts and head reads", async () => {
  const x = fixture();
  x.rows[0] = reply("anchor", 1);
  const reads: {
    kind: string;
    messageID?: string;
    lane?: "foreground" | "background";
  }[] = [];
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    x.transcript.options.facts = (
      input,
      _signal,
      _messages,
      _observed,
      lane,
    ) => {
      reads.push({ kind: "facts", lane });
      return Promise.resolve(factsFrom(
        x.rows.map((row, i) => scalarMessage(row, i + 1)),
        input.messages,
        input.cutoff,
      ));
    };
    x.transcript.options.head = (input) => {
      reads.push({
        kind: "head",
        messageID: input.messageID,
        lane: "background",
      });
      const seq = input.messageID
        ? x.rows.findIndex((row) => row.id === input.messageID) + 1
        : x.rows.length;
      return Promise.resolve({
        id: x.rows[seq - 1].id,
        seq,
        updated: x.rows.length,
      });
    };
    await x.transcript.check(sessionID);
    reads.length = 0;
    x.transcript.recovery.touch(sessionID, "anchor", "text");
    x.transcript.recovery.terminal(sessionID, "anchor");
    while (x.transcript.recovery.snapshot(sessionID).length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert(
      reads.some((read) => read.kind === "facts" && read.lane === "foreground"),
      "Fine recovery retains the foreground facts read",
    );
    reads.length = 0;
    x.rows[0] = {
      ...reply("anchor", 1),
      content: [{ type: "text", text: "Edited before append" }],
    } as NativeMessage;
    x.rows.push(reply("new-head", 2));
    await x.transcript.check(sessionID);
    assert(
      reads.some((read) =>
        read.kind === "head" && read.messageID === undefined
      ),
      "History checks the latest head",
    );
    assert(
      reads.some((read) => read.kind === "head" && read.messageID === "anchor"),
      "History rechecks the recovered anchor's witness",
    );
    assert(
      reads.some((read) => read.kind === "facts"),
      "History reads facts for newly acquired rows",
    );
    assert(
      reads.every((read) => read.lane === "background"),
    );
    assertEquals(x.projection.state.messageIDs, ["anchor", "new-head"]);
    assert(
      JSON.stringify(x.projection.messages()).includes("Edited before append"),
    );
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("a covered inbox cancellation still retires the queued projection", async () => {
  const x = fixture();
  const queued = {
    type: "session.inbox.enqueued",
    created: 2,
    durable: { aggregateID: "ses_history", seq: 2 },
    data: {
      sessionID: "ses_history",
      inboxID: "msg_queued",
      item: { type: "prompt", text: "queued" },
    },
  };
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.event(queued);
    assertEquals(x.projection.state.messageIDs, ["before", "msg_queued"]);
    x.rows.push(reply("new-head", 4));
    useHead(x, () => ({ id: "new-head", seq: 4, updated: 4 }));
    await x.transcript.check(sessionID);
    await x.transcript.event({
      type: "session.inbox.cancelled",
      durable: { aggregateID: "ses_history", seq: 3 },
      data: { sessionID: "ses_history", inboxID: "msg_queued" },
    });
    await x.transcript.event(queued);
    assertEquals(x.projection.state.messageIDs, ["before", "new-head"]);
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("history checkpoints cannot erase an event-owned running compaction summary", async () => {
  const x = fixture();
  x.rows.push({
    id: "compacting",
    type: "compaction",
    status: "running",
    reason: "manual",
    summary: "",
    time: { created: 2 },
  });
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.event({
      id: "evt_compact_start",
      type: "session.compaction.started",
      created: 2,
      data: {
        sessionID: "ses_history",
        inputID: "compacting",
        reason: "manual",
      },
    });
    await x.transcript.event({
      id: "evt_compact_delta",
      type: "session.compaction.delta",
      created: 3,
      data: { sessionID: "ses_history", text: "Live queued summary" },
    });
    assert(
      JSON.stringify(x.projection.messages()).includes("Live queued summary"),
    );
    await x.transcript.check(sessionID);
    assert(
      JSON.stringify(x.projection.messages()).includes("Live queued summary"),
      "A persisted unfinished checkpoint cannot consume newer event-owned summary source",
    );
    await x.transcript.event({
      id: "evt_compact_end",
      type: "session.compaction.ended",
      created: 4,
      data: {
        sessionID: "ses_history",
        inputID: "compacting",
        text: "Final owned summary",
      },
    });
    const page = await x.transcript.page(sessionID);
    const part = page.items.find((message) =>
      message.id === "compacting"
    )!.parts[0];
    assert(part.kind === "external");
    assertEquals(part.activity?.state?.key, "completed");
    assert(JSON.stringify(part).includes("Final owned summary"));
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("history checkpoints use native identities when a failure has a different presentation identity", async () => {
  const x = fixture();
  try {
    x.rows.push(
      {
        id: "native-failure",
        type: "idle",
        outcome: "failed",
        error: { type: "unknown", message: "Provider failure" },
        time: { created: 2 },
      } as NativeMessage,
    );
    x.projection.reset((await x.transcript.page(sessionID)).items);
    assert(
      x.projection.state.messageIDs.some((id) =>
        id.startsWith("request:failure:")
      ),
    );
    await x.transcript.check(sessionID);
    assert(
      x.gets.every((id) => x.rows.some((row) => row.id === id)),
      "A presentation identity must never reach the native reader",
    );
    assertEquals(x.diagnostics, []);
  } finally {
    await x.transcript.stop();
  }
});
Deno.test("acquired history detects and repairs a gap by itself, and stops on unsubscribe", async () => {
  const x = fixture(5);
  x.transcript.start();
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    x.rows.push(prompt("automatic", 2));
    const end = Date.now() + 1000;
    while (!x.projection.state.messagesByID.automatic) {
      if (Date.now() > end) {
        throw new Error("Automatic native history repair did not run");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    x.transcript.subscriptions(sessionID, 0);
    const count = x.reads.length;
    await new Promise((resolve) => setTimeout(resolve, 15));
    assertEquals(
      x.reads.length,
      count,
      "No checks survive the transcript demand",
    );
  } finally {
    await x.transcript.stop();
  }
});
Deno.test("gap repair crosses bounded pages and includes unknown native messages and parts", async () => {
  const x = fixture();
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    for (let i = 0; i < 230; i++) x.rows.push(prompt(`gap-${i}`, i + 2));
    const unknown = {
      ...reply("unknown-part", 240),
      content: [{ type: "future-part", value: "retained" }],
    } as unknown as NativeMessage;
    x.rows.push(unknown);
    x.rows.push(
      {
        id: "unknown-message",
        type: "future-message",
        value: "record",
        time: { created: 241 },
      } as unknown as NativeMessage,
    );
    await x.transcript.check(sessionID);
    assertEquals(x.projection.state.messageIDs.length, x.rows.length);
    assertEquals(x.projection.state.messageIDs.at(-1), "unknown-message");
    const part = x.projection.state.messagesByID["unknown-part"].parts.find(
      (p) => p.kind === "external" && p.name === "future-part",
    );
    assert(part?.kind === "external" && part.source?.ref);
    assert(
      (await x.transcript.source(
        sessionID,
        part.source.ref,
        new AbortController().signal,
      )).preview.includes("retained"),
    );
    assertEquals(
      mapMessage(x.rows.at(-1)!, sessionID, { order: 999 }).role,
      "context",
    );
    assert(x.reads.every((r) => r.limit <= 200));
  } finally {
    await x.transcript.stop();
  }
});
Deno.test("textless instruction sync leaves acquired reply identity and publication clock intact", async () => {
  const x = fixture();
  try {
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.check(sessionID);
    const { messageIDs, repliesByID } = x.projection.state;
    const historical = repliesByID.before;
    assert(historical);
    const clock = x.transcript.replay.clock(sessionID);
    const reads = x.reads.length;
    await x.transcript.event({
      type: "session.instructions.updated",
      id: "evt_initial_instructions",
      metadata: { instructions: { initial: true } },
      data: { sessionID: "ses_history", delta: { codemode: "hash" } },
    });
    assertEquals(x.transcript.replay.clock(sessionID), clock);
    assertEquals(x.reads.length, reads);
    assertStrictEquals(x.projection.state.messageIDs, messageIDs);
    assertStrictEquals(x.projection.state.repliesByID.before, historical);
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("unmapped native content replacement repairs the same identity without a new head", async () => {
  const x = fixture();
  try {
    x.rows.push(reply("replace", 2));
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.check(sessionID);
    x.rows[1] = {
      ...reply("replace", 2),
      content: [{ type: "future-part", value: "replacement" }],
    } as unknown as NativeMessage;
    await x.transcript.event({
      type: "session.message.content.updated",
      id: "evt_replace",
      data: { sessionID: "ses_history", messageID: "replace", content: [] },
    });
    await x.transcript.check(sessionID);
    const part = x.projection.state.messagesByID.replace.parts.find((p) =>
      p.kind === "external" && p.name === "future-part"
    );
    assert(part?.kind === "external" && part.source?.ref);
    assert(
      (await x.transcript.source(
        sessionID,
        part.source.ref,
        new AbortController().signal,
      )).preview.includes("replacement"),
    );
    assertEquals(x.projection.state.messageIDs, ["before", "replace"]);
    assert(
      !x.reads.some((r) => r.cursor === nativeCursor("replace")),
      "Replacement is a keyed read, not an older-history scan",
    );
  } finally {
    await x.transcript.stop();
  }
});

Deno.test("failed in-place repair retains its obligation even when the native head is unchanged", async () => {
  const x = fixture();
  try {
    x.rows.push(reply("replace-older", 2), prompt("later", 3));
    x.projection.reset((await x.transcript.page(sessionID)).items);
    await x.transcript.check(sessionID);
    x.rows[1] = {
      ...reply("replace-older", 2),
      content: [{ type: "future-part", value: "retried" }],
    } as unknown as NativeMessage;
    x.failure.next = new Error("temporary native read failure");
    await x.transcript.event({
      type: "session.message.content.updated",
      id: "evt_failed_read",
      data: { sessionID: "ses_history", messageID: "replace-older" },
    });
    await assertRejects(
      () => x.transcript.check(sessionID),
      Error,
      "temporary native read failure",
    );
    await x.transcript.check(sessionID);
    assert(
      x.projection.state.messagesByID["replace-older"].parts.some((p) =>
        p.kind === "external" && p.name === "future-part"
      ),
    );
  } finally {
    await x.transcript.stop();
  }
});
