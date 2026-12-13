// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { HarnessCore, HarnessSink } from "@otk/harness";
import type { ContentOp, MessagePage } from "@otk/protocol";
import { IndexStore } from "../../../../core/index/store.ts";
import { legacyReportBinding } from "../../../../core/reports/legacy-binding.ts";
import { reportedReads } from "../../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

Deno.test("legacy page publication applies digest turns on the host and skips body-only snapshots", async function testHostTurnProjection() {
  const id = "tstv1-root";
  const publication = new TranscriptPublication({
    replayops: 4,
    replaybytes: 30000,
  });
  const binding = legacyReportBinding({
    publication,
    now: () => 0,
    diagnostic() {},
  });
  const page = {
    sessionID: id,
    items: [],
    turns: { u: { boundary: { turnID: "u", complete: true } } },
  } as unknown as MessagePage;
  const summary = { version: 81 } as unknown as NonNullable<
    MessagePage["turns"][string]["summary"]
  >;
  const sent: MessagePage[] = [];
  const core = {
    start() {
      return Promise.resolve();
    },
    stop() {
      return Promise.resolve();
    },
    listMessages(
      _id: string,
      { publish }: Parameters<HarnessCore["listMessages"]>[1],
    ) {
      publish?.(page);
      return Promise.resolve(page);
    },
    snapshotMessages() {
      return Promise.resolve(page);
    },
  } as unknown as HarnessCore;
  binding.bind(core);
  const index = {
    get: () => ({ digest: { turns: { u: summary } } }),
  } as unknown as HarnessSink["index"];
  await core.start({ index } as HarnessSink);
  try {
    const result = await core.listMessages(id, {
      publish(value) {
        sent.push(value);
      },
    });
    assertEquals(sent[0].turns.u.summary, summary);
    assertEquals(result.turns.u.summary, summary);
    assertEquals(
      (await core.snapshotMessages!(id, {})).turns.u.summary,
      summary,
    );
    const bare = await core.snapshotMessages!(id, {
      scope: { messageIDs: ["u"], bodyOnly: true },
    });
    assertEquals(bare.turns.u.summary, undefined);
    assertEquals(page.turns.u.summary, undefined);
  } finally {
    await core.stop();
  }
});

Deno.test("legacy report ports bind to their start sink and retire with that start", async function testLegacyReportBinding() {
  const index = new IndexStore();
  const directory = "/work";
  const id = "tstv1-child" as SessionID;
  const binding = legacyReportBinding({
    publication: new TranscriptPublication({
      replayops: 4,
      replaybytes: 30000,
    }),
    now: () => 0,
    diagnostic: () => {},
  });
  const { report } = binding;
  const statuses: string[] = [];
  let prior: string | undefined;
  const core = {
    start() {
      const { stream } = report.open({});
      report.status({
        state: "connected",
        capabilities: ["permissions.feed"],
      });
      report.sessions({
        stream,
        upsert: [{ id, workspace: { kind: "directory", path: directory } }],
      });
      if (prior) {
        report.sessions({ stream: prior, upsert: [{ id, title: "Stale" }] });
      }
      prior = stream;
      report.requests({
        stream,
        session: id,
        upsert: [{ id: "approval", kind: "permission" }],
      });
      report.projects({
        stream,
        directories: { items: [{ directory, sessions: 1, owners: [] }] },
      });
      report.transcript({ stream, session: id, snapshot: { messages: [] } });
      report.close({ stream });
      return Promise.resolve();
    },
    stop() {
      return Promise.resolve();
    },
  } as unknown as HarnessCore;
  binding.bind(core);
  const outer = { ...core };
  binding.publishReads(outer);
  const sink: HarnessSink = {
    index,
    connection(state) {
      statuses.push(state);
    },
    indexReset() {},
    indexUpsert(row) {
      index.upsertMetadata(row);
    },
    indexRemove() {},
    bootstrapComplete() {},
    content() {},
    invalidate() {},
  };
  assertEquals(reportedReads(outer), undefined);
  await outer.start(sink);
  assertEquals(reportedReads(outer), reportedReads(core));
  assertEquals(statuses, ["connected"]);
  assertEquals(index.getMetadata(id)?.directory, directory);
  assertEquals(reportedReads(outer)?.requestViews(id).length, 1);
  await outer.stop();
  assertEquals(reportedReads(outer), undefined);
  report.status({ state: "reconnecting" });
  assertEquals(statuses, ["connected"]);
  await outer.start(sink);
  assertEquals(index.getMetadata(id)?.title, "Untitled session");
  await outer.stop();
});

Deno.test("the legacy report host delivers transcript operations to the start sink", async function testLiveTranscript() {
  const publication = new TranscriptPublication({
    replayops: 16,
    replaybytes: 30000,
  });
  const binding = legacyReportBinding({
    publication,
    now: () => 0,
    diagnostic: () => {},
  });
  const id = "tstv1-live" as SessionID;
  const ops: ContentOp[] = [];
  const core = {
    start() {
      publication.subscriptions(id, 1);
      const { stream } = binding.report.open({});
      binding.report.transcript({
        stream,
        session: id,
        upsert: {
          messages: [{
            id: "prompt",
            role: "user",
            time: { created: 10 },
            parts: [{ id: "prompt-text", kind: "text", text: "hello" }],
          }],
        },
      });
      return Promise.resolve();
    },
    stop() {
      return Promise.resolve();
    },
  } as unknown as HarnessCore;
  binding.bind(core);
  await core.start({
    index: new IndexStore(),
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    bootstrapComplete() {},
    content(session, op) {
      assertEquals(session, id);
      ops.push(op);
    },
    invalidate() {},
  });
  try {
    assertEquals(ops.map((op) => op.op), ["message.upsert"]);
  } finally {
    await core.stop();
  }
});
