// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionFact, SessionID } from "@otk/contract";
import type { ServerFrame, SessionListPage } from "@otk/protocol";
import type { OtkDb } from "@otk/store";
import { register as sessions } from "../../../../core/features/sessions.ts";
import { ProjectSummaries } from "../../../../core/index/project-summaries.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { SessionSupervision } from "../../../../core/index/supervision.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { hostContractAdapter } from "../../../../core/reports/host.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { RpcRegistry } from "../../../../core/ws/registry.ts";

const session = "tstv1-session" as SessionID;
const child = "tstv1-child" as SessionID;

function sessionProjections(members: string[] = []) {
  const index = new IndexStore();
  const packets: string[][] = [];
  let packet: string[] | undefined;
  index.batchPublications(function capturePacket(apply) {
    packet = [];
    packets.push(packet);
    try {
      apply();
    } finally {
      packet = undefined;
    }
  });
  index.observe(function collectRows(entry) {
    packet?.push(entry.id);
  });
  const publication = new TranscriptPublication({
    replayops: 30,
    replaybytes: 30000,
  });
  const bridge = createReportBridge({
    publication,
    now: () => 0,
    startGeneration: () => 1,
    diagnostic: () => {},
    declaredMembers: () => members,
    sink: {
      index,
      connection() {},
      indexReset: (rows) => index.resetMetadata(rows),
      indexUpsert: (row) => index.upsertMetadata(row),
      indexRemove: (id) => index.remove(id),
      content() {},
      bootstrapComplete() {},
      invalidate() {},
    },
  });
  const { stream } = bridge.open({});
  return { index, bridge, stream, packets };
}

Deno.test("one sessions report or complete is one publication packet", function testPacket() {
  const { bridge, stream, packets } = sessionProjections();
  bridge.sessions({
    stream,
    upsert: [{ id: session }, { id: child, parentID: session }],
  });
  bridge.sessions({
    stream,
    complete: { authority: "current", ids: [session, child], scope: {} },
  });
  assertEquals(packets, [[session, child], [session, child]]);
});

Deno.test("reported errors stay on the admitted index row until a new activity or clean report", function testSessionError() {
  const { index, bridge, stream } = sessionProjections();
  bridge.sessions({
    stream,
    upsert: [{ id: session, error: "Session failed" }],
  });
  assertEquals(index.getMetadata(session)?.attention.error, "Session failed");
  bridge.sessions({ stream, activity: [{ session, state: "busy" }] });
  assertEquals(index.getMetadata(session)?.attention.error, undefined);
  assertEquals(index.getMetadata(session)?.status, "busy");
  bridge.sessions({
    stream,
    activity: [{
      session,
      state: "ended",
      outcome: "error",
      cause: "Run failed",
    }],
  });
  assertEquals(index.getMetadata(session)?.attention.error, "Run failed");
  assertEquals(index.getMetadata(session)?.status, "idle");
  bridge.sessions({ stream, upsert: [{ id: session }] });
  assertEquals(index.getMetadata(session)?.attention.error, undefined);
});

Deno.test("an older session report cannot replace the admitted title, directory, or parent", function testSessionFreshness() {
  const { bridge, stream, index } = sessionProjections();
  bridge.sessions({
    stream,
    upsert: [{
      id: child,
      parentID: session,
      title: "New",
      workspace: { kind: "directory", path: "/new" },
      updated: 2,
    }],
  });
  bridge.sessions({
    stream,
    upsert: [{
      id: child,
      title: "Old",
      workspace: { kind: "directory", path: "/old" },
      updated: 1,
    }],
  });
  const row = index.getMetadata(child);
  assertEquals([row?.title, row?.directory, row?.parentID], [
    "New",
    "/new",
    session,
  ]);
});

Deno.test("session lists use the same admission and freshness merge as reports", function testListFreshness() {
  const { bridge, stream, index } = sessionProjections();
  bridge.sessions({
    stream,
    upsert: [{ id: child, title: "Latest", updated: 9, parentID: session }],
  });
  const current = index.getMetadata(child)!;
  assertEquals(
    bridge.mergeListed([{
      ...current,
      title: "Old",
      timeUpdated: 8,
      parentID: undefined,
    }]),
    [current],
  );
});

Deno.test("list scalars never take authority over live status, retry or error", function testListScalarActivity() {
  const { bridge, stream, index } = sessionProjections();
  const retry = { attempt: 2, message: "Back off", next: 15 };
  bridge.sessions({
    stream,
    upsert: [{
      id: child,
      title: "Live",
      updated: 9,
      retry,
      error: "Failed",
      activityAuthority: "current",
      activity: { session: child, state: "retrying" },
    }],
  });
  const live = index.getMetadata(child)!;
  for (const at of [8, 9, 10]) {
    bridge.mergeListed([{
      ...live,
      title: `Scalar ${at}`,
      timeUpdated: at,
      status: "idle",
      activityAuthority: "unknown",
      retry: undefined,
      attention: { ...live.attention, error: undefined },
    }]);
    const row = index.getMetadata(child)!;
    assertEquals(row.title, at === 8 ? "Live" : `Scalar ${at}`);
    assertEquals([row.status, row.retry, row.attention.error], [
      "retry",
      retry,
      "Failed",
    ]);
  }
});

Deno.test("session failure reports retain omitted observations and withdraw them only by name", function testSessionFailure() {
  const { bridge, stream, index } = sessionProjections();
  const failure: NonNullable<SessionFact["failure"]> = {
    revision: 12,
    currentRequestID: "request",
    observations: [{
      id: "observation",
      source: "http",
      operation: "shell",
      message: "Could not save history",
      kind: "storage",
      ref: "native",
      status: 500,
      requestID: "request",
      eventID: "event",
      cleared: false,
      failure: {
        code: "history.unavailable",
        retry: "same-intent",
        diagnosticID: "diagnostic",
      },
    }],
  };
  bridge.sessions({ stream, upsert: [{ id: child, updated: 1, failure }] });
  assertEquals(index.getMetadata(child)?.attention.errorState, failure);
  bridge.sessions({
    stream,
    upsert: [{ id: child, updated: 2, title: "New" }],
  });
  assertEquals(index.getMetadata(child)?.attention.errorState, failure);
  bridge.sessions({
    stream,
    upsert: [{ id: child, updated: 1, cleared: ["failure"] }],
  });
  assertEquals(index.getMetadata(child)?.attention.errorState, failure);
  bridge.sessions({
    stream,
    upsert: [{ id: child, updated: 2, cleared: ["failure"] }],
  });
  assertEquals(index.getMetadata(child)?.attention.errorState, {
    revision: 12,
    observations: [],
  });
});

Deno.test("named withdrawals clear completion and delivery; omission keeps them", function testWithdrawEvidence() {
  const { bridge, stream, index } = sessionProjections();
  const completion = { pending: ["queued"] };
  const delivered = { parentID: session, receipt: "proof", terminal: 7 };
  bridge.sessions({
    stream,
    upsert: [{
      id: child,
      activity: {
        session: child,
        state: "idle",
        completion,
        delivered,
      },
    }],
  });
  bridge.sessions({ stream, activity: [{ session: child, state: "busy" }] });
  assertEquals(index.getMetadata(child)?.activity, { completion, delivered });
  bridge.sessions({
    stream,
    upsert: [{
      id: child,
      activity: {
        session: child,
        state: "idle",
        withdrawn: ["completion", "delivered"],
      },
    }],
  });
  assertEquals(index.getMetadata(child)?.activity, {});
});

Deno.test("stream close keeps live index projections and downgrades request authority", function testClosePreservesProjections() {
  const { bridge, stream, index } = sessionProjections(["permissions.list"]);
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }, {
      id: child,
      parentID: session,
      workspace: { kind: "directory", path: "/fixture" },
      activityAuthority: "current",
    }],
  });
  bridge.requests({
    stream,
    session: child,
    upsert: [{ kind: "permission", id: "pending" }],
    complete: { authority: "current", ids: ["pending"] },
  });
  bridge.sessions({
    stream,
    activity: [{
      session: child,
      state: "ended",
      outcome: "error",
      cause: "Failed",
    }],
  });
  bridge.close({ stream });
  const row = index.getMetadata(child)!;
  assertEquals(row.attention.permissions, 1);
  assertEquals(row.attention.error, "Failed");
  assertEquals(row.activityAuthority, "stale");
  assertEquals(index.getMetadata(session)?.attention.childPermissions, 1);
  assertEquals(index.getMetadata(session)?.activityAuthority, "stale");
});

Deno.test("a reported project has its count before hydration and sessions.list finishes its bounded load through the index", async function testReportedProjectList() {
  const directory = "/fixture";
  const fact: SessionFact = {
    id: session,
    updated: 2,
    title: "Current",
    workspace: { kind: "directory", path: directory },
  };
  const frames: ServerFrame[] = [];
  const index = new IndexStore();
  const sums = new ProjectSummaries(function marks() {
    return {
      seen: 0,
      finish: index.getMetadata(session)?.activity?.terminal ?? 0,
    };
  }, function publish() {});
  index.observe(function summarize(row) {
    sums.entry(row);
  });
  const harness = hostContractAdapter({
    adapter(report) {
      let stream: string;
      return {
        start() {
          ({ stream } = report.open({}));
          report.projects({
            stream,
            directories: {
              complete: { authority: "current" },
              items: [{ directory, owners: [], sessions: 1 }],
            },
          });
          return Promise.resolve({});
        },
        stop() {
          report.close({ stream });
          return Promise.resolve({});
        },
        retire() {
          return Promise.resolve({});
        },
        sessions: {
          list() {
            // The list snapshot was taken before the report delivered this row.
            report.sessions({ stream, upsert: [fact] });
            return Promise.resolve({
              items: [{ ...fact, title: "Old", updated: 1 }],
            });
          },
          get() {
            throw new Error("unexpected keyed session read");
          },
          children() {
            throw new Error("unexpected children read");
          },
          identities() {
            throw new Error("unexpected identity read");
          },
        },
        messages: {
          list() {
            throw new Error("unexpected transcript read");
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  const rpc = new RpcRegistry(harness, {} as OtkDb);
  sessions(rpc, harness);
  await harness.core.start({
    index,
    connection() {},
    indexReset() {},
    indexRemove() {},
    content() {},
    bootstrapComplete() {},
    invalidate() {},
    indexUpsert(row) {
      index.upsertMetadata(row);
    },
    projectAuthority(authority) {
      sums.authority(authority);
    },
    projectSeeds(seeds) {
      sums.seed(seeds);
    },
  });
  try {
    assertEquals(sums.values.get(directory)?.authority, "current");
    assertEquals(sums.values.get(directory)?.sessionCount, 1);
    assertEquals(index.snapshotEntries().length, 0);
    const { signal } = new AbortController();
    const page = await rpc.dispatch("sessions.list", {
      directory,
      parentID: null,
    }, {
      id: "list",
      signal,
      defer() {},
      publish(frame) {
        frames.push(frame);
      },
    }, { signal }) as SessionListPage;
    assertEquals(page.load.state, "complete");
    assertEquals(
      page.items.map(function id(row) {
        return row.id;
      }),
      [session],
    );
    assertEquals(page.older, null);
    assertEquals(
      frames.some(function loading(frame) {
        return frame.t === "load.chunk" && frame.load.id === page.load.id &&
          frame.load.state === "loading";
      }),
      true,
    );
    assertEquals(page.items[0]?.title, "Current");
    assertEquals(index.getMetadata(session)?.title, "Current");
  } finally {
    await harness.core.stop();
  }
});

Deno.test("live execution evidence changes supervision on the admitted session row", function testExecutionEvidence() {
  const { bridge, stream, index } = sessionProjections();
  const supervision = new SessionSupervision();
  const verdict = () => supervision.session(index.getMetadata(session)!, 0);
  const row = { id: session, activityAuthority: "current" } as const;
  bridge.sessions({ stream, upsert: [row] });
  assertEquals(verdict().state, "none");
  bridge.sessions({
    stream,
    upsert: [{
      ...row,
      updated: 10,
      activity: {
        session,
        state: "busy",
        work: {
          keys: ["run"],
          fresh: true,
          items: [{
            id: "run",
            kind: "execution",
            label: "Execution",
            title: "Fixture",
            startedAt: 10,
          }],
        },
      },
    }],
  });
  assertEquals(verdict().state, "working");
  assertEquals(supervision.inputs(index.getMetadata(session)!).start, 10);
  bridge.sessions({
    stream,
    activity: [{
      session,
      state: "ended",
      at: 20,
      outcome: "idle",
      work: { keys: [], fresh: true, items: [] },
      terminal: {
        terminal: 20,
        runID: "run",
        outcome: "succeeded",
        origin: "live",
        observedLive: true,
      },
    }],
  });
  assertEquals(verdict().state, "finishedUnseen");
  assertEquals(verdict().runID, "run");
  assertEquals(supervision.inputs(index.getMetadata(session)!).work, false);
});

Deno.test("reported work, request, terminal, delivery and completion evidence land on the index row", function testSupervisionEvidence() {
  const { bridge, stream, index } = sessionProjections();
  bridge.sessions({ stream, upsert: [{ id: child, parentID: session }] });
  const failure = {
    code: "native.failed",
    retry: "none" as const,
    diagnosticID: "failure",
    facts: { reason: "native reason" },
  };
  const work = {
    keys: ["work"],
    fresh: true,
    shellsComplete: true,
    terminalShells: ["old"],
    items: [
      {
        id: "work",
        kind: "shell" as const,
        label: "Shell",
        title: "Child shell",
        startedAt: 1,
      },
    ],
  };
  const inputs = { keys: ["question"], fresh: false };
  const permissions = { keys: ["permission"], fresh: true };
  const delivered = {
    parentID: session,
    terminal: 9,
    runID: "run",
    receipt: "receipt",
  };
  const completion = {
    pending: ["queued"],
    continuation: ["remaining"],
    confirmed: 9,
  };
  bridge.sessions({
    stream,
    activity: [{
      session: child,
      state: "ended",
      outcome: "error",
      work,
      inputs,
      permissions,
      delivered,
      completion,
      terminal: {
        terminal: 9,
        runID: "run",
        origin: "historical",
        outcome: "failed",
        observedLive: true,
        acknowledgement: null,
        failure,
      },
    }],
  });
  assertEquals(index.getMetadata(child)?.activity, {
    work,
    inputs,
    permissions,
    delivered,
    completion,
    terminal: 9,
    runID: "run",
    outcome: "failed",
    terminalOrigin: "historical",
    terminalObservedLive: true,
    legacyAcknowledgement: null,
    terminalFailure: failure,
  });
  bridge.sessions({
    stream,
    activity: [{ session: child, state: "ended", terminal: { terminal: 10 } }],
  });
  const next = index.getMetadata(child)?.activity;
  assertEquals(next?.terminal, 10);
  assertEquals(next?.runID, undefined);
  assertEquals(next?.terminalFailure, undefined);
  assertEquals(next?.outcome, undefined);
});

Deno.test("complete session reports with current authority still refresh request attention projections for reset upserts", function testCompleteResetRefreshesRequestProjection() {
  const { bridge, index, stream } = sessionProjections(["permissions.list"]);
  bridge.status({ capabilities: ["permissions.list"] });
  bridge.sessions({
    stream,
    upsert: [{
      id: session,
      workspace: { kind: "directory", path: "/work" },
      activityAuthority: "current",
    }],
    complete: {
      scope: {},
      authority: "current",
      ids: [session],
    },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  bridge.requests({
    stream,
    session,
    upsert: [{ id: "per_1", kind: "permission" }],
  });
  bridge.sessions({
    stream,
    upsert: [{
      id: session,
      workspace: { kind: "directory", path: "/work" },
      updated: 99,
      activityAuthority: "current",
    }],
    complete: {
      scope: {},
      authority: "current",
      ids: [session],
    },
  });
  const row = index.getMetadata(session);
  assertEquals(row?.activityAuthority, "current");
  assertEquals(row?.attention.permissions, 1);
  assertEquals(row?.activity?.permissions, { keys: ["per_1"], fresh: true });
});
