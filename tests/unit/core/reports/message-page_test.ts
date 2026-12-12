// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessagePage } from "@otk/protocol";
import {
  buildMessagePage,
  foldCoveredCatchup,
  pageAgentColors,
} from "../../../../core/reports/message-page.ts";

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
