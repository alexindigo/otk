// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { AssistantMessage, ContentOp, MessagePage } from "@otk/protocol";
import {
  acquiredHelperLinks,
  associatePageCatchup,
  attachPageHelpers,
  buildMessagePage,
  enrichPageTurns,
  foldCoveredCatchup,
  pageAgentColors,
  pageHelperLinks,
  PageQuestionCut,
  pageTurnBoundaries,
} from "../../../../core/reports/message-page.ts";
import type { MessageFact, SessionID } from "@otk/contract";
import { knownDerived } from "@otk/protocol";
import { messageFactToMessage } from "../../../../core/reports/bridge.ts";
import { reportedPageRead } from "../../../../core/reports/page-read.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

const session: MessagePage["session"] = {
  id: "tstv1-a",
  directory: "/work",
  projectID: "project",
  title: "Example",
  archived: false,
  time: { created: 1, updated: 3 },
};
const from = { epoch: "publication", seq: 1 };
const clock = { ...from, seq: 2 };
const version = { generation: 2, revision: 3 };

Deno.test("first-page catchup keeps native reply associations without changing live replay", async function testCapturedReplyAssociations() {
  const publication = new TranscriptPublication({
    replayops: 16,
    replaybytes: 16_384,
  });
  const id = session.id;
  publication.replay.subscribed(id, true);
  const start = {
    clock: publication.replay.clock(id),
    version: publication.replay.version(id),
  };
  const missing: AssistantMessage = {
    id: "first-reply",
    sessionID: id,
    role: "assistant",
    agent: "build",
    model: { provider: "test", model: "model" },
    time: { created: 2 },
    tokens: {
      input: null,
      output: null,
      reasoning: null,
      cache: { read: null, write: null },
    },
    cost: null,
    interrupted: false,
    parts: [],
  };
  const runStatus = {
    turnID: "current-prompt",
    state: "retrying",
    at: 4,
    attempt: 2,
    cause: "test retry",
  } as const;
  const provisional = {
    ...missing,
    id: "second-reply",
    replyTo: "current-prompt",
    runStatus,
  };
  const unproven = { ...missing, id: "unproven-reply" };
  const outside = { ...missing, id: "outside-cut" };
  const ops: ContentOp[] = [
    { op: "message.upsert", message: missing },
    { op: "part.remove", messageID: missing.id, partID: "old-part" },
    { op: "message.upsert", message: provisional, restart: true },
    { op: "message.upsert", message: unproven },
    { op: "message.upsert", message: outside },
  ];
  const original = structuredClone(ops);
  const items: MessageFact[] = [
    {
      id: provisional.id,
      role: "assistant",
      replyTo: "parent-b",
      time: { created: 3 },
      parts: [],
    },
    {
      id: missing.id,
      role: "assistant",
      replyTo: "parent-a",
      time: { created: 2 },
      parts: [],
    },
    { id: unproven.id, role: "assistant", time: { created: 4 }, parts: [] },
  ];
  const acquired = structuredClone(items);
  const listMessages = reportedPageRead({
    publication,
    bridge: () => undefined,
    read() {
      for (const op of ops) publication.replay.publish(id, op);
      return Promise.resolve({
        session,
        items,
        prompt: { id: "current-prompt" },
      });
    },
  });
  const page = await listMessages(id, {});
  const frames = original.map((event, index) => ({
    clock: { ...start.clock, seq: index + 1 },
    event,
  }));
  assertEquals(items, acquired);
  const replayed = publication.replay.since(id, start)?.events;
  assert(replayed);
  assertEquals(replayed, frames);
  assertEquals(page.from, start.clock);
  assertEquals(page.clock, frames[4].clock);
  assertEquals(page.catchup, [
    {
      ...frames[0],
      event: {
        op: "message.upsert",
        message: { ...missing, replyTo: "parent-a" },
      },
    },
    frames[1],
    {
      ...frames[2],
      event: {
        op: "message.upsert",
        restart: true,
        message: {
          ...provisional,
          replyTo: "parent-b",
          runStatus: { ...runStatus, turnID: "parent-b" },
        },
      },
    },
    frames[3],
    frames[4],
  ]);

  const { catchup, sourceMessage } = associatePageCatchup(items, replayed);
  for (const index of [1, 3, 4]) {
    assertStrictEquals(catchup[index], replayed[index]);
  }
  for (const index of [0, 2]) {
    const { event } = catchup[index];
    const originalEvent: ContentOp = replayed[index].event;
    assert(
      event.op === "message.upsert" && originalEvent.op === "message.upsert",
    );
    assertStrictEquals(catchup[index].clock, replayed[index].clock);
    assertStrictEquals(sourceMessage(event.message), originalEvent.message);
  }
});

Deno.test("reported question anchors keep native call order and prompt association", function testQuestionAnchors() {
  const fact: MessageFact = {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [],
    questions: {
      messageID: "reply",
      turnID: "prompt",
      timing: {
        start: 1,
        end: 3,
        terminal: true,
        source: "native",
        busy: [{ start: 1, end: 3 }],
        waits: [],
      },
      questions: [{ callID: "a" }, { callID: "b" }],
    },
  };
  const body = messageFactToMessage(session.id as SessionID, fact);
  const cut = new PageQuestionCut([fact], function noReplacement() {});
  const result = cut.turns([body]);
  assertEquals(
    result?.map(function anchors(turn) {
      return [turn.turnID, turn.firstID, turn.lastID, turn.calls];
    }),
    [["prompt", "reply", "reply", ["a", "b"]]],
  );
});

Deno.test("reported page and task card share the helper summary; later scalar enrichment keeps acquired bodies", function testPageEnrichment() {
  const id = session.id as SessionID, child = "tstv1-child" as SessionID;
  const reply = messageFactToMessage(id, {
    id: "reply",
    role: "assistant",
    replyTo: "prompt",
    time: { created: 1 },
    parts: [{
      id: "tool",
      kind: "tool",
      call: {
        callID: "child",
        kind: "task",
        status: "running",
        time: {},
        childSessionID: child,
      },
    }],
  });
  const page = buildMessagePage({
    session,
    items: [reply],
    from,
    clock,
    version,
    catchup: [],
    turns: pageTurnBoundaries([reply]),
  });
  assertEquals(pageHelperLinks(id, page.items), [{
    parent: id,
    messageID: "reply",
    partID: "tool",
    child,
    order: { id: "reply", sourceOrder: undefined, time: { created: 1 } },
  }]);
  assertEquals(acquiredHelperLinks(page), pageHelperLinks(id, page.items));
  assertEquals(
    acquiredHelperLinks({
      ...page,
      catchup: [{
        clock,
        event: { op: "part.remove", messageID: "reply", partID: "tool" },
      }],
    }),
    [],
  );
  const summary = {
    state: "ready" as const,
    revision: 1,
    progress: knownDerived({ toolCount: 1 }, "reported-helper", 1),
  };
  attachPageHelpers(page, { [child]: summary });
  const part = page.items[0].parts[0];
  assertEquals(
    part.kind === "tool" && part.call.tool === "task" && part.call.progress,
    page.helpers[child],
  );
  const enriched = enrichPageTurns(page, {});
  assertEquals(enriched.items === page.items, true);
  assertEquals(enriched.turns, {
    prompt: { boundary: { turnID: "prompt", complete: false } },
  });
});

Deno.test("reported page folds covered rows and keeps the latest real prompt", function testFoldCoveredCatchup() {
  const prompt = {
    id: "prompt",
    sessionID: session.id,
    role: "user",
    time: { created: 10 },
    agent: "build",
    parts: [],
  } as const;
  const first: MessagePage["items"][number] = { ...prompt, parts: [] };
  const outside = { ...first, id: "outside", time: { created: 20 } };
  const updated = { ...first, agent: "plan" };
  assertEquals(
    foldCoveredCatchup([first], [
      { clock, event: { op: "message.upsert", message: outside } },
      { clock, event: { op: "message.remove", messageID: first.id } },
      { clock, event: { op: "message.upsert", message: updated } },
    ]),
    {
      items: [updated],
      prompt: {
        id: "prompt",
        agent: "plan",
        model: undefined,
        variant: undefined,
      },
    },
  );
});

Deno.test("reported page colors use native IDs and exclude agents not on the page", function testPageAgentColors() {
  assertEquals(
    pageAgentColors([{
      id: "prompt",
      sessionID: session.id,
      role: "user",
      time: { created: 1 },
      agent: "build",
      parts: [],
    }], [
      { id: "build", name: "Builder display name", color: "#aabbcc" },
      { id: "not-on-page", color: "#112233" },
    ]),
    { build: "#aabbcc" },
  );
});

Deno.test("message page preserves the publication cut, ordered bodies and catchup", function testMessagePagePublicationCut() {
  const items: MessagePage["items"] = [{
    id: "first",
    sessionID: session.id,
    role: "user",
    parts: [],
    time: { created: 1 },
  }];
  const catchup: MessagePage["catchup"] = [{
    clock,
    event: { op: "message.remove", messageID: "another" },
  }];
  const recovering = [{ messageID: "another", partID: "part", generation: 4 }];
  const turns = { first: { boundary: { turnID: "first", complete: false } } };
  const prompt = { id: "first" };
  const page = buildMessagePage({
    session,
    items,
    older: "opaque",
    from,
    clock,
    version,
    catchup,
    recovering,
    turns,
    prompt,
  });
  assertEquals(page, {
    sessionID: session.id,
    session,
    items,
    older: "opaque",
    from,
    clock,
    version,
    catchup,
    recovering,
    turns,
    helpers: {},
    prompt,
  });
});

Deno.test("a page with no older messages or ancillary facts has no invented data", function testEmptyMessagePage() {
  assertEquals(
    buildMessagePage({
      session,
      items: [],
      from,
      clock: from,
      version,
      catchup: [],
    }),
    {
      sessionID: session.id,
      session,
      items: [],
      older: null,
      from,
      clock: from,
      version,
      catchup: [],
      turns: {},
      helpers: {},
      recovering: [],
    },
  );
});
