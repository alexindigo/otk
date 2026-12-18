// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import { nativeCursor } from "../messages.ts";
import { nativePageSession } from "../transcript-reports.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

const sessionID = "opcv2-ses_revert_order";
const boundaryID = "msg_boundary";

for (
  const { name, source, cutoffOrder, expected } of [
    {
      name: "SQL cutoff",
      source: "sql:fixture",
      cutoffOrder: 73,
      expected: 73,
    },
    { name: "API position", source: "api:fixture", cutoffOrder: 73 },
    { name: "missing SQL cutoff", source: "sql:fixture" },
  ]
) {
  test(`V2 messages.list staged revert order: ${name}`, async function revertOrder() {
    const time = { created: 5_000, updated: 5_000 };
    const raw = {
      id: "ses_revert_order",
      projectID: "project",
      location: { directory: "/project" },
      time,
      revert: { messageID: boundaryID, files: [] },
    };
    const cursors: (string | null)[] = [];
    const { host } = await hostedTranscript(function read(path, query) {
      const base = "/api/session/ses_revert_order";
      if (path === base) return Response.json({ data: raw });
      if (path === `${base}/inbox`) return Response.json({ data: [] });
      if (path !== `${base}/message`) return;
      const cursor = query.get("cursor");
      cursors.push(cursor);
      return Response.json({
        data: cursor === null
          ? [{ id: boundaryID, type: "user", text: "Staged prompt", time }]
          : [],
        cursor: query.get("limit") === "1"
          ? { next: nativeCursor(boundaryID) }
          : {},
      });
    }, {});
    const factCutoffs: (string | undefined)[] = [];
    host.native.transcript.options.facts = function facts(input) {
      factCutoffs.push(input.cutoff);
      return Promise.resolve({
        source,
        cutoffOrder,
        contexts: {},
        metadata: { boundaries: [], cutoffCreated: time.created },
      });
    };
    const page = await host.core.listMessages(sessionID, {});
    const revert = page.session.revert;
    assert(revert);
    assertEquals(revert.boundaryID, boundaryID);
    assertEquals(revert.messageIDs, [boundaryID]);
    assertEquals(revert.sourceOrder, expected);
    assertEquals(Object.hasOwn(revert, "sourceOrder"), expected !== undefined);
    assertEquals(factCutoffs, [boundaryID]);
    assertEquals(cursors, [null, nativeCursor(boundaryID), null]);
  });
}

Deno.test("V2 page session omits cutoff order for a different staged boundary", function mismatch() {
  const fact = nativePageSession({
    id: sessionID,
    projectID: "project",
    directory: "/project",
    title: "Revert",
    archived: false,
    time: { created: 1, updated: 2 },
    revert: { boundaryID, messageIDs: [boundaryID], files: [] },
  }, { boundaryID: "msg_other", order: 73 });
  assert(fact.revert);
  assertEquals(fact.revert.boundaryID, boundaryID);
  assertEquals(Object.hasOwn(fact.revert, "sourceOrder"), false);
});
