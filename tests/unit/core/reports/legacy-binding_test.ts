// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { HarnessCore, HarnessSink } from "@otk/harness";
import type { ContentOp } from "@otk/protocol";
import { IndexStore } from "../../../../core/index/store.ts";
import { legacyReportBinding } from "../../../../core/reports/legacy-binding.ts";
import { reportedReads } from "../../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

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

Deno.test("a helper hold subscribes the child and then asks its adapter for the held facts", async function testHeldChild() {
  const publication = new TranscriptPublication({
    replayops: 16,
    replaybytes: 30000,
  });
  const binding = legacyReportBinding({
    publication,
    holdChildren: true,
    now: () => 0,
    diagnostic: () => {},
  });
  const parent = "tstv1-parent" as SessionID;
  const child = "tstv1-child" as SessionID;
  const calls: unknown[][] = [];
  const core = {
    start() {
      publication.subscriptions(parent, 1);
      const { stream } = binding.report.open({});
      binding.report.transcript({
        stream,
        session: parent,
        upsert: {
          messages: [{
            id: "reply",
            role: "assistant",
            time: { created: 1 },
            parts: [{
              id: "task",
              kind: "tool",
              call: {
                callID: "task",
                kind: "task",
                status: "running",
                time: {},
                childSessionID: child,
              },
            }],
          }],
        },
      });
      return Promise.resolve();
    },
    stop() {
      return Promise.resolve();
    },
    subscriptions(id: string, count: number) {
      calls.push(["subscriptions", id, count]);
    },
    holdTranscript(id: string, held: boolean) {
      calls.push(["hold", id, held]);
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
    content() {},
    invalidate() {},
  });
  try {
    assertEquals(calls, [["subscriptions", child, 1], ["hold", child, true]]);
  } finally {
    await core.stop();
    publication.stop();
  }
});
