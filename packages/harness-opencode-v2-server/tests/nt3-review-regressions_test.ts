// SPDX-License-Identifier: LGPL-3.0-only
import { bounded, test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";
import { assert, assertEquals } from "@std/assert";
import { createTranscriptProjection } from "@otk/client";
import { opencodeV2SessionID as ids } from "../ids.ts";
import type { NativeMessage } from "../messages.ts";
import { mapMessage } from "../classify.ts";

const nativeID = "ses_fixture";
const sid = ids.encode(nativeID);
const barrierID = "ses_dispatch";
const barrierSession = ids.encode(barrierID);

async function fixture(status = "completed") {
  const old = {
    id: "msg_old",
    type: "compaction",
    status,
    reason: "manual",
    summary: "Old summary",
    time: { created: 1 },
  } as NativeMessage;
  const projection = createTranscriptProjection();
  const updates: Parameters<typeof projection.apply>[0][] = [];
  let dispatched: PromiseWithResolvers<void> | undefined;
  const { host: { core }, frame } = await hostedTranscript(
    function readNativeNT3(path, query) {
      const base = `/api/session/${nativeID}`;
      const marker = `/api/session/${barrierID}`;
      if (path === base || path === marker) {
        return Response.json({
          data: {
            id: path === base ? nativeID : barrierID,
            projectID: "project",
            location: { directory: "/project" },
            time: { created: 1, updated: 3 },
          },
        });
      }
      if (path === `${base}/inbox` || path === `${marker}/inbox`) {
        return Response.json({ data: [] });
      }
      if (path === `${base}/message/${old.id}`) {
        return Response.json({ data: old });
      }
      if (path === `${base}/message`) {
        return Response.json({
          data: [old].slice(0, Number(query.get("limit"))),
          cursor: {},
        });
      }
    },
    {
      content(id, op) {
        if (id === sid) {
          updates.push(op);
          projection.apply(op);
        }
        if (id === barrierSession && op.op === "session.selection") {
          dispatched?.resolve();
        }
      },
    },
  );
  core.subscriptions(sid, 1);
  core.subscriptions(barrierSession, 1);
  let sequence = 7;
  let markerSequence = 0;
  async function event(
    type: string,
    created: number,
    data: Record<string, unknown>,
    id = `evt_${type}_${created}`,
  ) {
    dispatched = Promise.withResolvers<void>();
    frame({
      type,
      id,
      created,
      // Keep retry and compaction delta ephemeral. The first native step
      // establishes retry's sequence anchor; stale timestamps still reach
      // transcript admission because durable delivery order is independent.
      ...(type !== "session.retry.scheduled" &&
          type !== "session.compaction.delta"
        ? { durable: { aggregateID: nativeID, seq: ++sequence } }
        : {}),
      data: { sessionID: nativeID, ...data },
    });
    // Serial SSE dispatch must finish the tested event before the following
    // selection can reach the sink. Use another session so it cannot affect
    // the transcript under assertion, including for events that publish nothing.
    frame({
      type: "session.agent.selected",
      id: `evt_dispatch_${++markerSequence}`,
      created,
      durable: { aggregateID: barrierID, seq: markerSequence },
      data: { sessionID: barrierID, agent: "build" },
    });
    await bounded(`dispatch ${id}`, dispatched.promise);
    dispatched = undefined;
  }
  function start(id: string, created: number) {
    return event("session.step.started", created, {
      assistantMessageID: id,
      started: created,
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
    });
  }
  function retry(id: string, created: number) {
    return event("session.retry.scheduled", created, {
      assistantMessageID: id,
      attempt: 2,
      at: 30000,
      error: { type: "provider", message: "Retry cause" },
    });
  }
  function hasRetry(id: string) {
    return projection.messages().find((m) => m.id === id)?.parts.some((p) =>
      p.id === `${id}:retry`
    );
  }
  return { core, projection, updates, event, start, retry, hasRetry };
}

test("NT3 stale step rejection preserves the active retry and retained history", async function staleStep() {
  const f = await fixture();
  await f.start("msg_reply", 10);
  await f.retry("msg_reply", 11);
  assert(f.hasRetry("msg_reply"));
  await f.start("msg_reply", 5);
  assert(f.hasRetry("msg_reply"));
  assert(f.projection.messages().some((m) => m.id.startsWith("record:")));
});
test("NT3 admitted step retires only its own assistant retry", async function retryOwnership() {
  const f = await fixture();
  await f.start("msg_one", 10);
  await f.retry("msg_one", 11);
  await f.start("msg_two", 12);
  await f.retry("msg_two", 13);
  assert(f.hasRetry("msg_one"));
  assert(f.hasRetry("msg_two"));
  await f.start("msg_two", 14);
  assertEquals(f.hasRetry("msg_two"), false);
  assert(f.hasRetry("msg_one"));
});
test("NT3 malformed step admission preserves retry while execution settlement clears the session", async function executionSettlement() {
  const f = await fixture();
  await f.start("msg_one", 10);
  await f.retry("msg_one", 11);
  await f.event("session.step.started", 12, {
    assistantMessageID: "msg_one",
    agent: "build",
  });
  assert(f.hasRetry("msg_one"));
  await f.event("session.execution.failed", 13, {
    error: { type: "provider", message: "Stopped" },
  });
  assertEquals(f.hasRetry("msg_one"), false);
  assert(f.projection.messages().some((m) => m.id.startsWith("record:")));
});
for (const phase of ["delta", "ended"] as const) {
  test(`NT3 historical compaction mapping cannot take ownership of active ${phase}`, async function compactionOwnership() {
    const f = await fixture();
    await f.event("session.compaction.started", 10, {
      reason: "manual",
      inputID: "msg_current",
    });
    const beforePage = f.updates.length;
    const page = await f.core.listMessages(sid, {});
    assertEquals(page.items[0].id, "msg_old");
    const afterPage = f.updates.length;
    // The host publishes the first page as a snapshot. Account for that
    // publication separately from the original SSE-only projection.
    assertEquals(
      f.updates.slice(beforePage, afterPage).flatMap(function publishedRow(op) {
        return op.op === "message.upsert" ? [op.message.id] : [];
      }),
      ["msg_old"],
    );
    await f.event(`session.compaction.${phase}`, 11, {
      reason: "manual",
      text: "Current summary",
    });
    const live = createTranscriptProjection();
    for (const op of f.updates.slice(0, beforePage)) live.apply(op);
    for (const op of f.updates.slice(afterPage)) live.apply(op);
    const current = live.messages().find((m) => m.id === "msg_current")!;
    assert(JSON.stringify(current).includes("Current summary"));
    if (phase === "ended") {
      assertEquals(live.messages().map((m) => m.id), ["msg_current"]);
      const part = current.parts[0];
      assert(part.kind === "external");
      assertEquals(part.activity?.state?.key, "completed");
    }
  });
}
test("NT3 a snapshot may seed an absent active compaction and terminal-only records stay distinct", async function compactionSnapshot() {
  const f = await fixture("running");
  f.projection.reset((await f.core.listMessages(sid, {})).items);
  await f.event("session.compaction.delta", 10, { text: " appended" });
  assert(
    JSON.stringify(f.projection.messages()[0]).includes(
      "Old summary appended",
    ),
  );
  await f.event("session.compaction.ended", 11, {
    text: "Completed seeded summary",
  });
  const ended = f.projection.messages()[0].parts[0];
  assert(ended.kind === "external");
  assertEquals(ended.activity?.state?.key, "completed");
  await f.event("session.compaction.ended", 12, {
    text: "Independent terminal summary",
  }, "evt_independent");
  assertEquals(f.projection.messages().map((m) => m.id), [
    "msg_old",
    "msg_independent",
  ]);
});
Deno.test("NT3 completed boundary matcher accepts every declared completion dialect", () => {
  const source = Deno.readTextFileSync(
    new URL("../../../tests/browser/pages/transcript.ts", import.meta.url),
  );
  const declared = source.match(/completed: \/(\^Context compacted[^\n]+)\/,/);
  assert(declared);
  const pattern = new RegExp(declared[1]);
  for (const native of [undefined, { messages: [] }]) {
    for (
      const tokens of [undefined, {
        input: 20,
        output: 3,
        reasoning: 2,
        cache: { read: 5, write: 0 },
      }]
    ) {
      const message = mapMessage(
        {
          id: "msg_complete",
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "Summary",
          native,
          tokens,
          time: { created: 1 },
        } as NativeMessage,
        sid,
        { order: 1 },
      );
      const part = message.parts[0];
      assert(part.kind === "external");
      assert(pattern.test(part.activity!.title), part.activity!.title);
    }
  }
});
