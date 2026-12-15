// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { bounded, test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";
import { assert, assertEquals } from "@std/assert";
import { createTranscriptProjection } from "@otk/client";
import { opencodeV2SessionID as ids } from "../ids.ts";
import type { NativeMessage } from "../messages.ts";
import type { V2Event } from "../stream.ts";
import type { TranscriptFacts } from "../transcript-reads.ts";

type ContentOp = Parameters<
  NonNullable<Parameters<typeof hostedTranscript>[1]["content"]>
>[1];

const sessionID = ids.encode("ses_fixture");
const promptID = "msg_1df75333f001iPxLDqjf1F59iI";
const finalID = "msg_1df75504a001AoEU85efrkGkHO";
const previousID = "msg_1df754ff7001cKMpXJHkrXytA5";
const policy: Parameters<typeof hostedTranscript>[2] = {
  bridgepages: 4,
  prefetchms: 1000,
  prefetchbytes: 100000,
  coolms: 1000,
  preloadms: 1000,
  concurrency: 2,
  replayops: 128,
  replaybytes: 1048576,
  recoveryconcurrency: 2,
  recoverypending: 32,
  retryms: 100,
};
function nativeFixture(
  options: { latest?: string; unfinished?: boolean } = {},
) {
  const raw: Extract<NativeMessage, { type: "assistant" }> = {
    id: finalID,
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "scripted" },
    content: [{ type: "text", text: "Projection step 101." }],
    time: { created: 916, ...(options.unfinished ? {} : { completed: 919 }) },
  };
  const previous = {
    ...raw,
    id: previousID,
    time: { created: 907, completed: 915 },
  };
  const session = {
    id: "ses_fixture",
    projectID: "project",
    location: { directory: "/project" },
    time: { created: 1, updated: 919 },
  };
  const facts: TranscriptFacts = {
    source: "sql:causal-fixture",
    contexts: {
      [previousID]: { order: 907, replyTo: promptID },
      [finalID]: { order: 916, replyTo: promptID },
    },
    metadata: {
      prompt: { id: options.latest ?? promptID },
      boundaries: [{
        turnID: promptID,
        firstID: previousID,
        lastID: finalID,
        complete: true,
      }],
    },
  };
  return { session, raw, previous, facts };
}

function event(type: string, extra: Record<string, unknown> = {}): V2Event {
  return {
    type: `session.${type}`,
    created: type === "step.started" ? 916 : 919,
    durable: {
      aggregateID: "ses_fixture",
      seq: type === "step.started" ? 916 : 919,
    },
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: finalID,
      ...extra,
    },
  };
}

function startEvent(extra: Record<string, unknown> = {}): V2Event {
  return event("step.started", {
    started: 916,
    agent: "build",
    model: { providerID: "fake", id: "scripted" },
    ...extra,
  });
}

async function hostedFixture(
  options?: Parameters<typeof nativeFixture>[0],
  beforeFacts?: () => Promise<void>,
) {
  const { session, raw, previous, facts } = nativeFixture(options);
  const updates: ContentOp[] = [];
  const { host } = await hostedTranscript(
    function readNativeCausalContext(path, query) {
      const base = "/api/session/ses_fixture";
      if (path === base) return Response.json({ data: session });
      if (path === `${base}/inbox`) return Response.json({ data: [] });
      if (path === `${base}/message/${finalID}`) {
        return Response.json({ data: raw });
      }
      if (path !== `${base}/message`) return;
      return Response.json({
        data: [raw, previous].slice(0, Number(query.get("limit"))),
        cursor: {},
      });
    },
    {
      content(_id, op) {
        updates.push(op);
      },
    },
    policy,
    testPublication(),
  );
  const { core, capabilities, native: { transcript } } = host;
  transcript.options.facts = async function readFacts() {
    if (beforeFacts) await beforeFacts();
    return structuredClone(facts);
  };
  core.subscriptions(sessionID, 1);
  return {
    core,
    transcript,
    updates,
    facts,
    raw,
    source: capabilities?.source,
  };
}

test("V2 API event ordering advances its scalar frontier instead of walking acquired contexts", async function scalarFrontier() {
  const f = await hostedFixture();
  f.facts.source = "api:frontier";
  await f.core.listMessages(sessionID, {});
  for (let i = 0; i < 60; i++) {
    await f.transcript.event({
      id: `evt_frontier_${i}`,
      type: "session.synthetic",
      created: 1,
      data: { sessionID: "ses_fixture", text: `Record ${i}` },
    });
  }
  const rows = f.updates.flatMap((op) =>
    op.op === "message.upsert" && op.message.id.startsWith("msg_frontier_")
      ? [op.message]
      : []
  );
  assertEquals(
    rows.map((row) => row.sourceOrder),
    Array.from({ length: 60 }, (_, i) => 917 + i),
  );
});

test("V2 causal context: native parent survives scalar fallback in page, live and sealed replay", async function nativeParent() {
  const f = await hostedFixture({ latest: "msg_fallback", unfinished: true });
  f.raw.metadata = { parentID: "msg_native_parent" };
  f.facts.contexts[finalID].replyTo = "msg_fallback";
  const page = await f.core.listMessages(sessionID, {});
  assertEquals(page.items.find((m) => m.id === finalID)?.role, "assistant");
  const archived = (await f.core.snapshotMessages!(sessionID, {})).items.find(
    (m) => m.id === finalID,
  );
  assert(archived?.role === "assistant");
  assertEquals(archived.replyTo, "msg_native_parent");
  const before = f.updates.length;
  for (const type of ["step.streamed", "step.ended"]) {
    await f.transcript.event(event(type));
  }
  const headers = f.updates.slice(before).filter((op) =>
    op.op === "message.upsert" && op.message.id === finalID
  );
  assert(headers.length > 0);
  assert(
    headers.every((op) =>
      op.op === "message.upsert" && op.message.role === "assistant" &&
      op.message.replyTo === "msg_native_parent"
    ),
  );
  const next = await f.core.listMessages(sessionID, {});
  const projection = createTranscriptProjection();
  projection.reset(next.items);
  for (const { event } of next.catchup) projection.apply(event);
  const mapped = projection.messages().find((m) => m.id === finalID);
  assert(mapped?.role === "assistant");
  assertEquals(mapped.replyTo, "msg_native_parent");
});
test("V2 Source recovery keeps a longer native checkpoint instead of substituting its short retained prefix", async function longerNativeSource() {
  const f = await hostedFixture({ unfinished: true });
  // A snapshot mints the reference without seeding a live assistant record.
  const page = await f.core.snapshotMessages!(sessionID, {});
  const ref = page.items.find((m) => m.id === finalID)?.source?.ref;
  assert(f.source && ref);
  const signal = new AbortController().signal;

  await f.transcript.event(event("text.started", { ordinal: 0 }));
  await f.transcript.event(event("text.delta", {
    ordinal: 0,
    delta: "Projection",
  }));
  const checkpoint = await f.source.getSource(sessionID, ref, signal);
  assertEquals(
    JSON.parse(checkpoint.preview).content[0].text,
    "Projection step 101.",
  );

  // Trailing spaces can disappear in rendering, but these raw bytes diverge.
  await f.transcript.event(event("text.delta", { ordinal: 0, delta: "  " }));
  const divergent = await f.source.getSource(sessionID, ref, signal);
  assertEquals(JSON.parse(divergent.preview).content[0].text, "Projection  ");
});

test("V2 causal context: captured 102-call final headers cannot split first-page replay", async function capturedFinalHeaders() {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const f = await hostedFixture(undefined, function holdScalarRead() {
    entered.resolve();
    return gate.promise;
  });
  const reading = f.core.listMessages(sessionID, {});
  try {
    await bounded("native scalar read entered", entered.promise);
    await f.transcript.event(startEvent());
    await f.transcript.event(
      event("text.ended", { ordinal: 0, text: "Projection step 101." }),
    );
    await f.transcript.event(event("step.streamed"));
    await f.transcript.event(event("step.ended", { finish: "stop" }));
    // The retained trace has three final-message headers before page/catchup.
    assertEquals(
      f.updates.filter((op) => op.op === "message.upsert").length,
      3,
    );
    gate.resolve();
    const page = await reading;
    const projection = createTranscriptProjection();
    projection.reset(page.items);
    for (const { event } of page.catchup) projection.apply(event);
    assertEquals(projection.state.replyIDs, [`reply:${promptID}`]);
    assertEquals(
      projection.messages().map((message) =>
        message.role === "assistant" && message.replyTo
      ),
      [promptID, promptID],
    );
    assert(
      page.catchup.every(({ event }) =>
        event.op !== "message.upsert" || event.message.role !== "assistant" ||
        event.message.replyTo === promptID
      ),
    );
    assert(
      JSON.stringify(projection.messages()).includes("Projection step 101."),
    );
  } finally {
    gate.resolve();
    await reading.catch(() => {});
  }
});

test("V2 causal context: native parentID admits a live assistant before baseline", async function parentBeforeBaseline() {
  const f = await hostedFixture();
  await f.transcript.event(startEvent({ parentID: promptID }));
  const header = f.updates.find((op) => op.op === "message.upsert");
  assert(
    header?.op === "message.upsert" && header.message.role === "assistant",
  );
  assertEquals(header.message.replyTo, promptID);
});

test("V2 causal context: native parent metadata wins over a newer open prompt", async function metadataParent() {
  const f = await hostedFixture({ latest: "msg_newer_prompt" });
  await f.core.listMessages(sessionID, {});
  const before = f.updates.length;
  const start = startEvent({ assistantMessageID: "msg_parented_step" });
  await f.transcript.event({ ...start, metadata: { parentID: promptID } });
  const header = f.updates.slice(before).find((op) =>
    op.op === "message.upsert"
  );
  assert(
    header?.op === "message.upsert" && header.message.role === "assistant",
  );
  assertEquals(header.message.replyTo, promptID);
});

test("V2 causal context: accepted native open prompt anchors a later unknown step", async function openPromptAnchor() {
  const f = await hostedFixture();
  await f.core.listMessages(sessionID, {});
  const before = f.updates.length;
  await f.transcript.event(startEvent({
    assistantMessageID: "msg_next",
    started: 920,
  }));
  const header = f.updates.slice(before).find((op) =>
    op.op === "message.upsert"
  );
  assert(
    header?.op === "message.upsert" && header.message.role === "assistant",
  );
  assertEquals(header.message.replyTo, promptID);
});

test("V2 causal context: scalar message association survives a newer current prompt", async function scalarAssociation() {
  const f = await hostedFixture({
    latest: "msg_newer_prompt",
    unfinished: true,
  });
  await f.core.listMessages(sessionID, {});
  const before = f.updates.length;
  await f.transcript.event(startEvent());
  const header = f.updates.slice(before).find((op) =>
    op.op === "message.upsert"
  );
  assert(
    header?.op === "message.upsert" && header.message.role === "assistant",
  );
  assertEquals(header.message.replyTo, promptID);
});
