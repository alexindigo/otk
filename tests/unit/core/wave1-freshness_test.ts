// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { Harness } from "@otk/harness";
import { entityKey, type FormRequest } from "@otk/protocol";
import type { OtkDb } from "@otk/store";
import { register as registerForms } from "../../../core/features/forms.ts";
import { RequestAttention } from "../../../core/features/request-attention.ts";
import { EntityStates } from "../../../core/index/entity-states.ts";
import { IndexStore } from "../../../core/index/store.ts";
import {
  hasFreshPendingInputs,
  SessionSupervision,
} from "../../../core/index/supervision.ts";
import { createReportBridge } from "../../../core/reports/bridge.ts";
import { bindReportedReads } from "../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../core/transcript-publication.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { ManualClock } from "../../support/manual-clock.ts";

function setupBridge(declared: string[] = [
  "permissions.feed",
  "questions.feed",
  "forms.feed",
]) {
  const index = new IndexStore();
  const clock = new ManualClock();
  const states = new EntityStates(
    new SessionSupervision(),
    index,
    () => {},
    clock,
  );
  const stop = index.observe((entry) => {
    states.session(entry, 0);
  });
  const bridge = createReportBridge({
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    now: clock.now,
    startGeneration: () => 1,
    diagnostic() {},
    declaredMembers: () => declared,
    sink: {
      index,
      indexUpsert: (row) => index.upsertMetadata(row),
      indexReset: (rows) => index.resetMetadata(rows),
      indexRemove: (id) => index.remove(id),
      connection() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
    },
  });
  return {
    index,
    clock,
    states,
    bridge,
    close() {
      stop();
      states.close();
      bridge.dispose();
    },
  };
}

Deno.test("2.357: live question on uninventoried session immediately blocks lamp while keeping absence coverage unknown", () => {
  const f = setupBridge();
  const session = "tstv1-new" as SessionID;
  const { stream } = f.bridge.open({});
  try {
    f.bridge.sessions({
      stream,
      upsert: [{
        id: session,
        workspace: { kind: "directory", path: "/repo" },
        activityAuthority: "current",
      }],
      activity: [{
        session,
        state: "busy",
        work: { keys: ["exec:1"], fresh: true },
      }],
    });
    assertEquals(f.states.get(entityKey("session", session))?.state, "working");

    f.bridge.requests({
      stream,
      session,
      upsert: [{
        kind: "question",
        id: "q_live",
        questions: [{
          text: "Which browser?",
          options: [],
          multiple: false,
          custom: true,
        }],
      }],
    });
    assertEquals(f.bridge.requestsCovered(session, "question"), false);
    const state = f.states.get(entityKey("session", session));
    assertEquals(state?.state, "blocked");
    assertEquals(state?.cause, "question");
    assertEquals(state?.evidence?.questions, 1);
    assertEquals(state?.evidence?.requests?.questions, [{ id: "q_live" }]);
  } finally {
    f.close();
  }
});

Deno.test("A1 & A4: fresh ACP-style permission and session form keep distinct HMAC handles and cause='form'", () => {
  const f = setupBridge();
  f.index.requestID = (sid, kind, id) => `hmac:${sid}:${kind}:${id}`;
  const session = "acp-ses_1" as SessionID;
  const { stream } = f.bridge.open({});
  const attention = new RequestAttention(f.index, () => false);
  try {
    f.bridge.sessions({
      stream,
      upsert: [{
        id: session,
        workspace: { kind: "directory", path: "/repo" },
        activityAuthority: "current",
      }],
    });
    f.bridge.requests({
      stream,
      session,
      upsert: [{
        kind: "form",
        id: "frm_1",
        owner: { kind: "session" },
        directory: "/repo",
        title: "Need input",
        fields: [],
      }],
    });
    const formState = f.states.get(entityKey("session", session));
    assertEquals(formState?.state, "blocked");
    assertEquals(formState?.cause, "form");
    assertEquals(formState?.evidence?.forms, 1);
    assertEquals(formState?.evidence?.questions, 0);
    assertEquals(formState?.evidence?.requests?.forms, [{
      id: `hmac:${session}:form:frm_1`,
    }]);
    assertEquals(formState?.evidence?.requests?.questions, []);
    assertEquals(attention.attentionOf(session), ["form"]);

    const entry = f.index.get(session)!;
    const projected = attention.project(entry, {
      epoch: 1,
      directory: "/repo",
      crumbs: [],
      rows: [],
    });
    assertEquals(projected.activity?.forms?.keys, [
      `hmac:${session}:form:frm_1`,
    ]);
    assertEquals(projected.activity?.inputs?.keys, [
      `hmac:${session}:form:frm_1`,
    ]);
    assertEquals(hasFreshPendingInputs(f.index.getMetadata(session)), true);

    // ACP-style permission with fresh: undefined on open stream is immediately actionable.
    f.bridge.requests({
      stream,
      session,
      upsert: [{ kind: "permission", id: "perm_1", options: [] }],
    });
    assertEquals(f.bridge.requestsCovered(session, "permission"), false);
    f.clock.runNext();
    assertEquals(f.index.getMetadata(session)?.activity?.permissions, {
      keys: ["perm_1"],
      fresh: true,
    });
    // Closing the stream preserves activityAuthority="stale" (A3) and clears freshness.
    f.bridge.close({ stream });
    assertEquals(f.index.getMetadata(session)?.activityAuthority, "stale");
    assertEquals(hasFreshPendingInputs(f.index.getMetadata(session)), false);
  } finally {
    attention.close();
    f.close();
  }
});

Deno.test("A4: singleton form.list({ directory }) includes location forms from ReportBridge", async () => {
  const f = setupBridge(["forms.feed"]);
  const { stream } = f.bridge.open({});
  const core = {} as Harness["core"];
  bindReportedReads(core, () => f.bridge);
  const harness = { core, capabilities: {} } as unknown as Harness;
  const rpc = new RpcRegistry(harness, {} as OtkDb);
  registerForms(rpc, harness);
  try {
    f.bridge.requestsAtLocation?.({
      stream,
      directory: "/repo-a",
      upsert: [{
        kind: "form",
        id: "loc_a",
        owner: { kind: "location", directory: "/repo-a" },
        directory: "/repo-a",
        title: "Location A",
        fields: [],
      }],
    });
    f.bridge.requestsAtLocation?.({
      stream,
      directory: "/repo-b",
      upsert: [{
        kind: "form",
        id: "loc_b",
        owner: { kind: "location", directory: "/repo-b" },
        directory: "/repo-b",
        title: "Location B",
        fields: [],
      }],
    });
    const listA = await rpc.dispatch("form.list", {
      directory: "/repo-a",
    }) as FormRequest[];
    assertEquals(listA.map((row) => row.id), ["loc_a"]);
    const listAll = await rpc.dispatch("form.list", {}) as FormRequest[];
    assertEquals(listAll.map((row) => row.id).sort(), ["loc_a", "loc_b"]);
  } finally {
    f.close();
  }
});

Deno.test("A6: applyPulledRequests refuses to promote fresh=false cached rows to current coverage", () => {
  const f = setupBridge(["permissions.list"]);
  const session = "tstv1-s1" as SessionID;
  const { stream } = f.bridge.open({});
  try {
    f.bridge.sessions({
      stream,
      upsert: [{
        id: session,
        workspace: { kind: "directory", path: "/repo" },
        activityAuthority: "current",
      }],
    });
    f.bridge.requests({
      stream,
      session,
      upsert: [{ kind: "permission", id: "existing" }],
      complete: { kind: "permission", ids: ["existing"], authority: "current" },
    });
    assertEquals(f.bridge.requestsCovered(session, "permission"), true);

    const { token } = f.bridge.markRequests({ session, kind: "permission" });
    f.bridge.applyPulledRequests({
      session,
      token,
      items: [{ kind: "permission", id: "stale_cached", fresh: false }],
    });
    assertEquals(f.bridge.requestsCovered(session, "permission"), false);
    assertEquals(
      f.bridge.requestViews(session).map((op) => op.request.id).sort(),
      ["existing", "stale_cached"],
    );
    assertEquals(
      f.index.getMetadata(session)?.activity?.permissions?.fresh,
      true,
    );
  } finally {
    f.close();
  }
});

Deno.test("C5 & C6: mergeSessionMetadata, reconcileCompleteActivity, and coverage helpers agree", () => {
  const f = setupBridge(["permissions.list"]);
  const session = "tstv1-c5" as SessionID;
  const { stream } = f.bridge.open({});
  try {
    f.bridge.sessions({
      stream,
      upsert: [{
        id: session,
        title: "Live Title",
        updated: 20,
        workspace: { kind: "directory", path: "/repo" },
        activityAuthority: "current",
        retry: { attempt: 1, message: "retry", next: 30 },
      }],
      activity: [{
        session,
        state: "busy",
        work: { keys: ["shell:1"], fresh: true },
        completion: { pending: [], continuation: ["cont:1"] },
      }],
    });

    // Scalar list with older timeUpdated and unknown authority never clobbers live work.
    f.bridge.mergeListed([{
      ...f.index.getMetadata(session)!,
      title: "Older Scalar",
      timeUpdated: 10,
      status: "idle",
      activityAuthority: "unknown",
      activity: { work: { keys: [], fresh: false } },
    }]);
    assertEquals(f.index.getMetadata(session)?.status, "busy");
    assertEquals(f.index.getMetadata(session)?.activity?.work?.keys, [
      "shell:1",
    ]);

    // Older timeUpdated on a live stream report still updates live status/activity/retry.
    f.bridge.sessions({
      stream,
      upsert: [{
        id: session,
        title: "Older Title",
        updated: 15,
        activityAuthority: "current",
      }],
      activity: [{
        session,
        state: "idle",
        work: { keys: ["shell:2"], fresh: true },
      }],
    });
    assertEquals(f.index.getMetadata(session)?.title, "Live Title");
    assertEquals(f.index.getMetadata(session)?.status, "idle");
    assertEquals(f.index.getMetadata(session)?.activity?.work?.keys, [
      "shell:2",
    ]);

    // reconcileCompleteActivity clears lingering work/continuation even when status === "idle".
    f.bridge.sessions({
      stream,
      activity: [],
      activityComplete: { authority: "current" },
    });
    assertEquals(f.index.getMetadata(session)?.activity?.work, {
      keys: [],
      fresh: true,
    });
    assertEquals(
      f.index.getMetadata(session)?.activity?.completion?.continuation,
      [],
    );

    // C6: undeclared kind with no pending entry agrees across both coverage helpers.
    const unseeded = "tstv1-unseeded" as SessionID;
    assertEquals(f.bridge.uncoveredRequestSessions(unseeded, "form"), []);
    assertEquals(f.bridge.requestsCovered(unseeded, "form"), true);
    assertEquals(
      f.bridge.uncoveredRequestSessions(unseeded, "permission"),
      [unseeded],
    );
    assertEquals(f.bridge.requestsCovered(unseeded, "permission"), false);
  } finally {
    f.close();
  }
});
