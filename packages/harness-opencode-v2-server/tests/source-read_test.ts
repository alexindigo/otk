// SPDX-License-Identifier: LGPL-3.0-only
import { parseSourceRef, sourceAt } from "../native-source.ts";
import { assert, assertEquals } from "@std/assert";
import type { MessagePolicy } from "../native-policies.ts";
import { bounded, test } from "../../../tests/support/resources.ts";
import { assertHostedReadRejects } from "../../../tests/support/hosted-failures.ts";
import { mapMessage } from "../map.ts";
import type { NativeMessage } from "../messages.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";

type ContentOp = Parameters<
  NonNullable<Parameters<typeof hostedTranscript>[1]["content"]>
>[1];

const sid = "opcv2-ses_fixture";
const policy: MessagePolicy = {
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
test("V2 loaded records carry references; a Source read derives the exact source again", async function sourceRead() {
  const raw = {
    id: "msg_notice",
    type: "synthetic",
    text: "body",
    metadata: { envelope: true },
    time: { created: 1 },
  } as NativeMessage;
  const published = Promise.withResolvers<ContentOp>();
  let reads = 0, fail = false, missing = false;
  const path = "/api/session/ses_fixture/message/";
  const { host, frame } = await hostedTranscript(function read(request) {
    if (!request.startsWith(path)) return;
    reads++;
    if (missing) {
      return Response.json({
        _tag: "MessageNotFoundError",
        message: "gone",
      }, { status: 404 });
    }
    if (fail) {
      // A reachable native rejection exercises source.read, not the
      // distinct source.unreachable failure used for a transport outage.
      return Response.json({
        _tag: "InvalidRequestError",
        message: "native read failed",
      }, { status: 400 });
    }
    assertEquals(request.slice(path.length), "msg_notice");
    return Response.json({ data: raw });
  }, {
    content(id, op) {
      if (id === sid && op.op === "message.upsert") published.resolve(op);
    },
  }, policy);
  const source = host.capabilities?.source;
  assert(source);
  host.core.subscriptions(sid, 1);
  frame({
    type: "session.synthetic",
    id: "evt_notice",
    created: 1,
    metadata: { envelope: true },
    durable: { seq: 1, aggregateID: "ses_fixture" },
    data: { sessionID: "ses_fixture", text: "body" },
  });
  const upsert = await bounded(
    "source references published",
    published.promise,
  );
  assert(upsert?.op === "message.upsert");
  const part = upsert.message.parts[0];
  assert(part.kind === "external" && part.source?.ref);
  assertEquals(part.source.preview, undefined);
  // Declared content keeps exactly its copy text.
  assertEquals(part.source.payload, "body");
  assertEquals(reads, 0);
  const derived = mapMessage(raw, sid, { order: 1 });
  for (const ref of [upsert.message.source!.ref!, part.source.ref]) {
    const view = await source.getSource(sid, ref, new AbortController().signal);
    assertEquals(view, sourceAt(derived, parseSourceRef(ref).path));
    assert(view.preview.includes('"envelope":true'));
  }
  assertEquals(reads, 2);
  fail = true;
  // Every failure says why, in the plugin's words, with a fitting next step.
  async function failure(ref: string) {
    const error = await assertHostedReadRejects(() =>
      source!.getSource(sid, ref, new AbortController().signal)
    );
    return [error.code, error.facts?.reason, error.facts?.recovery];
  }
  assertEquals(await failure(part.source.ref), [
    "source.read",
    "opencode could not return the native message",
    "Retry",
  ]);
  missing = true;
  assertEquals(await failure(part.source.ref), [
    "source.message",
    "The native message for this record no longer exists",
    "This record's source is no longer available",
  ]);
  assertEquals(await failure("v2:garbage"), [
    "source.reference",
    "This source reference is no longer valid",
    "Reload the conversation, then open Source again",
  ]);
});
