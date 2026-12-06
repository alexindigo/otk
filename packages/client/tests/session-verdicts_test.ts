// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { IndexEntry, PublicFailure } from "@otk/protocol";
import {
  connectRequests,
  fixtureFailure,
  type FixtureRequest,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import { createSession, SidecarConnection } from "../mod.ts";
import { RequestFailure } from "../failures.ts";
import {
  createSessionVerdicts,
  isSessionMissing,
} from "../session-verdicts.ts";

const missing = (): PublicFailure => ({
  code: "session.missing",
  retry: "none",
  diagnosticID: crypto.randomUUID(),
  facts: { reason: "That session is no longer available." },
});
const target = { sidecarId: "server", sessionID: "opcv1-s" };
const row = (timeUpdated: number, deleted = false) =>
  ({
    id: "opcv1-s",
    timeUpdated,
    ...(deleted ? { deleted: {} } : {}),
  }) as unknown as IndexEntry;

Deno.test("only the Directory's refusal is a missing session", () => {
  assertEquals(isSessionMissing(new RequestFailure(missing())), true);
  assertEquals(
    isSessionMissing(new RequestFailure(fixtureFailure("resource.missing"))),
    false,
  );
  assertEquals(isSessionMissing(new Error("session.missing")), false);
});

Deno.test("a refusal stands until a newer live index row shows the session", () => {
  let current: IndexEntry | undefined = row(5);
  const changed: string[] = [];
  const verdicts = createSessionVerdicts(
    () => current,
    (t) => changed.push(t.sessionID),
  );
  assertEquals(verdicts.refused(target), undefined);
  verdicts.refuse(target, new RequestFailure(missing()));
  verdicts.refuse(target, new RequestFailure(missing()));
  assertEquals(changed, ["opcv1-s"]);
  assert(verdicts.refused(target));
  current = row(5);
  assert(verdicts.refused(target), "the same row is not new evidence");
  current = row(9, true);
  assert(verdicts.refused(target), "a tombstone is not positive evidence");
  current = row(9);
  assertEquals(verdicts.refused(target), undefined);
});

Deno.test("a session unknown to the index is cleared by its first live row", () => {
  let current: IndexEntry | undefined = undefined;
  const verdicts = createSessionVerdicts(() => current);
  verdicts.refuse(target, new RequestFailure(missing()));
  assert(verdicts.refused(target));
  current = row(1);
  assertEquals(verdicts.refused(target), undefined);
});

const policy = {
  bridgepages: 4,
  coolms: 300000,
  recoveryconcurrency: 2,
  recoverypending: 128,
  preloadms: 30000,
  concurrency: 4,
  replayops: 2,
  replaybytes: 4096,
  prefetchms: 300000,
  prefetchbytes: 67108864,
  retryms: 5,
};

function fixture() {
  const frames: FixtureRequest[] = [];
  const subscriptions: boolean[] = [];
  const connection = new SidecarConnection("http://fixture.invalid", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.send = (frame) => {
    if (frame.t === "request") frames.push(frame);
  };
  connectRequests(connection.rpc);
  connection.supports = () => false;
  connection.subscribe = (_id, on) => {
    subscriptions.push(on);
  };
  const owner = createSession(() => connection, () => undefined);
  const reads = () =>
    frames.filter((frame) => frame.method === "session.messages");
  const fail = (error: PublicFailure) => {
    const frame = reads().at(-1)!;
    assert(frame);
    replyRequest(connection.rpc, frame, undefined, error);
    frames.splice(frames.indexOf(frame), 1);
  };
  const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
  const stop = () => {
    owner.stop();
    connection.rpc.close();
  };
  return { owner, frames, reads, fail, wait, stop, subscriptions };
}

Deno.test("a refused read stops recovery, unsubscribes and is never read again", async () => {
  const f = fixture();
  try {
    f.owner.open(target);
    assertEquals(f.reads().length, 1);
    f.fail(missing());
    await f.wait(30);
    assertEquals(f.reads().length, 0, "no recovery timer after a refusal");
    assertEquals(f.subscriptions.at(-1), false);
    assertEquals(f.owner.state.loading, false);
    f.owner.open({ sidecarId: "server", sessionID: "opcv1-other" });
    f.owner.open(target);
    await f.wait(30);
    assertEquals(
      f.reads().filter((frame) =>
        (frame.params as { sessionID: string }).sessionID === "opcv1-s"
      ).length,
      0,
      "reopening a refused session does not read it",
    );
  } finally {
    f.stop();
  }
});

Deno.test("an ordinary read failure still recovers once", async () => {
  const f = fixture();
  try {
    f.owner.open(target);
    f.fail(fixtureFailure("native.unavailable"));
    await f.wait(30);
    assertEquals(f.reads().length, 1, "the recovery read");
  } finally {
    f.stop();
  }
});
