// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { assert, assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { test } from "../../../tests/support/resources.ts";
import { isAssistantTerminal } from "../native-message-state.ts";
import type { NativeMessage } from "../messages.ts";
import { factsFrom, scalarMessage } from "../transcript-reads.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

type ContentOp = Parameters<
  NonNullable<Parameters<typeof hostedTranscript>[1]["content"]>
>[1];

test("V2 terminal page without an end releases streams and requires a fresh start to reopen", async function terminalPage() {
  const raw: NativeMessage = {
    id: "msg_closed",
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "scripted" },
    content: [{ type: "text", text: "Interrupted body." }],
    time: { created: 1 },
    error: { type: "aborted", message: "Interrupted" },
  };
  const updates: ContentOp[] = [];
  const publication = testPublication(cfg().messages);
  const { host: { core, native: { transcript } } } = await hostedTranscript(
    function readTerminalPage(path) {
      const base = "/api/session/ses_clock";
      if (path === base) {
        return Response.json({
          data: {
            id: "ses_clock",
            projectID: "p",
            location: { directory: "/p" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === `${base}/message`) {
        return Response.json({ data: [raw], cursor: {} });
      }
      if (path === `${base}/inbox`) return Response.json({ data: [] });
    },
    {
      content(_id, op) {
        updates.push(op);
      },
    },
    cfg().messages,
    publication,
  );
  transcript.options.facts = function readPageFacts(input) {
    return Promise.resolve(factsFrom([scalarMessage(raw, 1)], input.messages));
  };
  const id = "opcv2-ses_clock";
  core.subscriptions(id, 1);
  const page = await core.listMessages(id, {});
  assertEquals(isAssistantTerminal(page.items[0]), true);
  const text = page.items[0].parts.find((part) => part.kind === "text");
  assert(text?.kind === "text");
  assertEquals(text.stream, undefined);
  raw.error = undefined;
  const refreshed = await core.listMessages(id, {});
  assertEquals(isAssistantTerminal(refreshed.items[0]), true);
  assert(refreshed.items[0].role === "assistant");
  assertEquals(refreshed.items[0].time.completed, undefined);
  assertEquals(publication.part(id, raw.id, text.id), undefined);
  const count = updates.length,
    data = {
      sessionID: "ses_clock",
      assistantMessageID: raw.id,
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
    };
  await transcript.event({
    type: "session.step.started",
    created: 3,
    data: { ...data, started: 1 },
  });
  assertEquals(updates.length, count);
  await transcript.event({
    type: "session.step.started",
    created: 4,
    data: { ...data, started: 4 },
  });
  const last = updates.filter((op) => op.op === "message.upsert").at(-1)!;
  assert(last.op === "message.upsert");
  assertEquals(last.restart, true);
  assertEquals(isAssistantTerminal(last.message), false);
});

test("V2 terminal event without a clock does not manufacture an observation-time endpoint", async function terminalEvent() {
  const updates: ContentOp[] = [];
  const { host: { core, native: { transcript } } } = await hostedTranscript(
    function noNativeRead() {
      return undefined;
    },
    {
      content(_id, op) {
        updates.push(op);
      },
    },
  );
  const id = "opcv2-ses_clock",
    data = {
      sessionID: "ses_clock",
      assistantMessageID: "msg_clockless",
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
    };
  core.subscriptions(id, 1);
  await transcript.event({ type: "session.step.started", created: 1, data });
  await transcript.event({
    type: "session.step.failed",
    data: { ...data, error: { type: "aborted", message: "Interrupted" } },
  });
  const final = updates.filter((op) => op.op === "message.upsert").at(-1)!;
  assert(final.op === "message.upsert" && final.message.role === "assistant");
  assertEquals(final.message.time.completed, undefined);
  assertEquals(final.message.terminal, true);
  await transcript.event({
    type: "session.step.started",
    created: 3,
    data: { ...data, started: 3 },
  });
  const restarted = updates.filter((op) => op.op === "message.upsert").at(-1)!;
  assert(restarted.op === "message.upsert");
  assertEquals(restarted.restart, true);
});

test("V2 live and reloaded output clocks share the native streamed edge, not terminal bookkeeping", async function outputClock() {
  const id = "opcv2-ses_clock", messageID = "msg_clock";
  const data = { sessionID: "ses_clock", assistantMessageID: messageID };
  const raw: NativeMessage = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "scripted" },
    content: [],
    time: { created: 1, streamed: 3, completed: 4 },
  };
  const updates: ContentOp[] = [];
  const { host: { core, native: { transcript } } } = await hostedTranscript(
    function readNativeClock(path) {
      const base = "/api/session/ses_clock";
      if (path === base) {
        return Response.json({
          data: {
            id: data.sessionID,
            projectID: "p",
            location: { directory: "/p" },
            time: { created: 1, updated: 4 },
          },
        });
      }
      if (path === `${base}/message`) {
        return Response.json({ data: [raw], cursor: {} });
      }
    },
    {
      content(_id, op) {
        updates.push(op);
      },
    },
  );
  transcript.options.facts = function readClockFacts(input) {
    return Promise.resolve(factsFrom([scalarMessage(raw, 1)], input.messages));
  };
  core.subscriptions(id, 1);
  await transcript.event({
    type: "session.step.started",
    created: 1,
    data: {
      ...data,
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
    },
  });
  await transcript.event({ type: "session.step.streamed", created: 3, data });
  await transcript.event({ type: "session.step.ended", created: 4, data });
  const final = updates.filter((op) => op.op === "message.upsert").at(-1)!;
  // The snapshot reads the persisted body without overlaying the live clock.
  const loaded = (await core.snapshotMessages!(id, {})).items[0];
  assert(final.op === "message.upsert" && final.message.role === "assistant");
  assert(loaded.role === "assistant");
  assertEquals(final.message.time.lastOutput, loaded.time.lastOutput);
  assertEquals(loaded.time.lastOutput, 3);
});
