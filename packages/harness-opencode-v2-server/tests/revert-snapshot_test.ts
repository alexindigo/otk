// SPDX-License-Identifier: LGPL-3.0-only
import { assertHostedReadRejects } from "../../../tests/support/hosted-failures.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { assertEquals } from "@std/assert";
import { factsFrom, scalarMessage } from "../transcript-reads.ts";
import type { V2Client } from "../client.ts";
import type { MessagePolicy } from "../native-policies.ts";
import type { NativeMessage, NativeSession } from "../messages.ts";
import { registration } from "../registration.ts";

function fixture(revert?: NativeSession["revert"]) {
  const id = "opcv2-ses_fixture", reads: string[] = [];
  const publication = testPublication();
  let scans = 0;
  const row: NativeMessage = {
    id: "p",
    type: "user",
    text: "Exact prompt",
    time: { created: 1 },
  };
  const api = {
    session: {
      get: () =>
        Promise.resolve({
          id: "ses_fixture",
          projectID: "project",
          title: "Fixture",
          location: { directory: "/repo" },
          time: { created: 1, updated: 1 },
          revert,
        }),
      message: {
        get: (input: { messageID: string }) => {
          reads.push(input.messageID);
          publication.publish(id, {
            op: "message.remove",
            messageID: "unrelated",
          });
          return Promise.resolve(row);
        },
      },
    },
    message: {
      list: () => {
        scans++;
        throw new Error("Archive must not scan the transcript");
      },
    },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const policy: MessagePolicy = {
    prefetchms: 1000,
    bridgepages: 4,
    prefetchbytes: 1000,
    coolms: 1000,
    preloadms: 1000,
    concurrency: 1,
    replayops: 10,
    replaybytes: 10000,
    recoveryconcurrency: 1,
    recoverypending: 10,
    retryms: 100,
  };
  const { core, native } = hostedFixture(
    registration,
    { serviceFile: "", harness: cfg().harness, messages: policy },
    {},
    publication,
  );
  Object.defineProperty(native.stream, "client", { value: client });
  const transcript = native.transcript;
  transcript.options.facts = function facts(input) {
    return Promise.resolve({
      ...factsFrom([scalarMessage(row, 1)], input.messages),
      source: "sql",
    });
  };
  type HostSnapshotInput = Parameters<
    NonNullable<typeof core.snapshotMessages>
  >[1];
  function snapshot(
    scope: NonNullable<HostSnapshotInput["scope"]>,
    signal?: AbortSignal,
  ) {
    return core.snapshotMessages!(id, { scope }, signal);
  }
  return { transcript, publication, snapshot, id, reads, scans: () => scans };
}

Deno.test("V2 scoped archive reads only requested bodies and validates without bodies despite unrelated activity", async () => {
  const { transcript, publication, snapshot, id, reads } = fixture();
  try {
    const signal = new AbortController().signal;
    const page = await snapshot({ messageIDs: ["p"] }, signal);
    assertEquals(page.items.map((m) => m.id), ["p"]);
    assertEquals(page.revisions, { p: 0 });
    assertEquals(page.clock.seq > page.from.seq, true);
    const validation = await snapshot({
      messageIDs: ["p"],
      validate: true,
    }, signal);
    assertEquals(validation.items, []);
    assertEquals(validation.revisions, { p: 0 });
    assertEquals(reads, ["p"]);
    publication.publish(id, {
      op: "part.remove",
      messageID: "p",
      partID: "text",
    });
    const changed = await snapshot({
      messageIDs: ["p"],
      validate: true,
    }, signal);
    assertEquals(changed.revisions!.p > page.revisions!.p, true);
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 scoped archive resolves retained display IDs without a native body read", async () => {
  const { transcript, snapshot, id, reads } = fixture();
  const retained: NonNullable<
    Parameters<typeof transcript.requests.put>[0]["outcome"]
  > = {
    id: "request:failure:fixture",
    sessionID: id,
    role: "context",
    time: { created: 2 },
    parts: [],
  };
  try {
    await transcript.requests.put({
      id: "failure:fixture",
      sessionID: id,
      outcome: retained,
      position: { after: 1, rank: 1, basis: "stream" },
    });
    const page = await snapshot({
      messageIDs: ["p", retained.id],
    });
    assertEquals(page.items.map((m) => m.id), ["p", retained.id]);
    assertEquals(page.items[1].sourceOrder, 1.5);
    assertEquals(reads, ["p"]);
  } finally {
    await transcript.stop();
  }
});

Deno.test("a cold V2 witness-only snapshot reads the staged boundary without acquiring presentation", async () => {
  const { transcript, snapshot, reads, scans } = fixture({ messageID: "p" });
  try {
    const validation = await snapshot({
      messageIDs: ["p"],
      validate: true,
    });
    assertEquals(scans(), 0);
    assertEquals(reads, []);
    assertEquals(validation.session.revert?.boundaryID, "p");
    assertEquals(validation.items, []);
    assertEquals(validation.revisions, { p: 0 });
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 single-body history does not fall back to reconstructing missing context", async () => {
  const { transcript, snapshot, reads, scans } = fixture({ messageID: "p" });
  try {
    const error = await assertHostedReadRejects(
      () =>
        snapshot({
          messageIDs: ["p"],
          bodyOnly: true,
        }),
    );
    assertEquals(error.code, "unsupported");
    assertEquals(reads, []);
    assertEquals(scans(), 0);
  } finally {
    await transcript.stop();
  }
});
