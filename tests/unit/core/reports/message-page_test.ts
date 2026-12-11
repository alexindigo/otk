// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessagePage } from "@otk/protocol";
import { buildMessagePage } from "../../../../core/reports/message-page.ts";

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
