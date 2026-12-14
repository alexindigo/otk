// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { Client } from "../client.ts";
import { Messages } from "../messages.ts";
import { Transcript } from "../transcript.ts";
import { mapSession } from "../map.ts";

function fixture() {
  const settings = cfg(), id = "opcv1-s", reads: string[] = [];
  const publication = testPublication(settings.messages);
  const { replay } = publication;
  const reader = new Messages(
    new Client(settings.harness, () => {
      throw new Error("No collection scan");
    }),
    () => "/repo",
  );
  reader.get = (_id, messageID): ReturnType<Messages["get"]> => {
    reads.push(messageID);
    replay.publish(id, { op: "message.remove", messageID: "unrelated" });
    return Promise.resolve({
      info: {
        id: messageID,
        sessionID: "s",
        role: "user",
        time: { created: 1 },
      },
      parts: [{
        id: "text",
        sessionID: "s",
        messageID,
        type: "text",
        text: "Exact prompt",
      }],
    });
  };
  const native = {
    id: "s",
    directory: "/repo",
    projectID: "project",
    title: "Fixture",
    time: { created: 1, updated: 1 },
    revert: { messageID: "p" },
  };
  const infoReads: string[] = [];
  const t = new Transcript({
    reader,
    raw: () => Promise.resolve(native),
    info: (raw) => {
      infoReads.push(raw.id);
      return Promise.resolve(mapSession(raw));
    },
    decorate: (message) => message,
    summaries: () => ({}),
  });
  function unexpectedRead(): Promise<never> {
    return Promise.reject(new Error("Unexpected read outside archive"));
  }
  function lifecycle() {
    return Promise.resolve({});
  }
  const host = hostedRegistration(
    {
      core: 1,
      kind: "opencode-v1",
      displayName: "OpenCode",
      sessionCodes: { mint: "opcv1", accept: ["opcv1"] },
      create() {
        return {
          start: lifecycle,
          stop: lifecycle,
          retire: lifecycle,
          sessions: {
            get: unexpectedRead,
            list: unexpectedRead,
            children: unexpectedRead,
            identities: unexpectedRead,
          },
          messages: { list: unexpectedRead },
          capabilities: {
            "messages.snapshot": {
              snapshot(input, { signal }) {
                return t.readSnapshotFacts(
                  input.id,
                  input.before,
                  input.scope,
                  signal,
                );
              },
              metadata(input, { signal }) {
                return t.readSnapshotMetadata(input.id, signal);
              },
            },
          },
        };
      },
    },
    settings.messages,
    publication,
  );
  return {
    t,
    id,
    reads,
    infoReads,
    snapshot: host.core.snapshotMessages!,
    stop: host.core.stop,
  };
}

Deno.test("V1 scoped archive reads only requested bodies and validates without bodies despite unrelated activity", async () => {
  const { t, id, reads, snapshot, stop } = fixture();
  try {
    const signal = new AbortController().signal;
    const page = await snapshot(id, { scope: { messageIDs: ["p"] } }, signal);
    assertEquals(page.items.map((m) => m.id), ["p"]);
    assertEquals(page.revisions, { p: 0 });
    assertEquals(page.clock.seq > page.from.seq, true);
    const validation = await snapshot(
      id,
      { scope: { messageIDs: ["p"], validate: true } },
      signal,
    );
    assertEquals(validation.items, []);
    assertEquals(validation.revisions, { p: 0 });
    assertEquals(reads, ["p"]);
  } finally {
    t.release();
    await stop();
  }
});

Deno.test("V1 archive cannot use a cached baseline retired before the scoped read resumes", async () => {
  const { t, id, reads, snapshot, stop } = fixture();
  try {
    await t.session(id);
    const scoped = snapshot(id, { scope: { messageIDs: ["p"] } });
    t.invalidate(id);
    await assertRejects(() => scoped);
    assertEquals(reads, []);
    assertEquals(
      (await snapshot(id, {
        scope: { messageIDs: ["p"] },
      })).items.map((m) => m.id),
      ["p"],
    );
  } finally {
    t.release();
    await stop();
  }
});

Deno.test("a cold V1 witness-only snapshot reads the staged boundary without acquiring presentation", async () => {
  const { t, id, reads, infoReads, snapshot, stop } = fixture();
  try {
    const validation = await snapshot(id, {
      scope: { messageIDs: ["p"], validate: true },
    });
    assertEquals(infoReads, []);
    assertEquals(reads, []);
    assertEquals(validation.session.revert?.boundaryID, "p");
    assertEquals(validation.items, []);
    assertEquals(validation.revisions, { p: 0 });
  } finally {
    t.release();
    await stop();
  }
});
