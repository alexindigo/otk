// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { persistedProjectIdentities, SessionIndex } from "@otk/harness";
import {
  type DeliveredEvidence,
  entityKey,
  entityRetainsTranscript,
  type SessionMetadata,
} from "@otk/protocol";
import { attachDeliveryReceipts } from "../../../core/digest/delivery-attach.ts";
import {
  identityMetadataStub,
  restorableUnseenIdentity,
} from "../../../core/features/inbox.ts";
import {
  checkoutContribution,
  EntityStates,
  sessionCheckoutFinishBucket,
} from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";

const emptyAttention = {
  permissions: 0,
  questions: 0,
  childPermissions: 0,
  childQuestions: 0,
};

function sampleChild(id: string, parentID: string): SessionMetadata {
  return {
    id,
    parentID,
    directory: "/repo",
    projectID: "proj",
    title: "Helper",
    timeCreated: 1,
    timeUpdated: 200,
    archived: false,
    status: "idle",
    activity: { terminal: 200, runID: "run_1", outcome: "succeeded" },
    attention: emptyAttention,
  };
}

Deno.test("attachDeliveryReceipts joins delivery facts onto terminal supervision and identity reads", () => {
  const receipt: DeliveredEvidence = {
    parentID: "ses_parent",
    receipt: "msg_done",
    terminal: 200,
    runID: "run_1",
  };
  const lookup = (ids: readonly string[]) =>
    ids.includes("ses_child") ? [{ id: "ses_child", delivered: receipt }] : [];
  const root: SessionMetadata = {
    ...sampleChild("ses_parent", "ses_parent"),
    parentID: undefined,
  };
  const child = sampleChild("ses_child", "ses_parent");
  const terminals = attachDeliveryReceipts(
    {
      t: "read.result",
      run: "r",
      id: 1,
      kind: "supervision.terminals",
      part: 0,
      last: true,
      value: [root, child],
    },
    lookup,
  );
  assertEquals(
    terminals.t === "read.result" && terminals.kind === "supervision.terminals"
      ? terminals.value.map((row) => row.activity?.delivered)
      : undefined,
    [undefined, receipt],
  );
  const batch = attachDeliveryReceipts(
    {
      t: "read.result",
      run: "r",
      id: 2,
      kind: "identity.batch",
      part: 0,
      last: true,
      value: [
        { id: "ses_parent", directory: "/repo" },
        {
          id: "ses_child",
          directory: "/repo",
          parentID: "ses_parent",
        },
      ],
    },
    lookup,
  );
  assertEquals(
    batch.t === "read.result" && batch.kind === "identity.batch"
      ? batch.value
      : undefined,
    [
      { id: "ses_parent", directory: "/repo" },
      {
        id: "ses_child",
        directory: "/repo",
        parentID: "ses_parent",
        delivered: receipt,
      },
    ],
  );
});

Deno.test("restorableUnseenIdentity rejects delivered helpers, archived rows, and closed tasks while preserving unseen roots", () => {
  const supervision = new SessionSupervision();
  const receipt: DeliveredEvidence = {
    parentID: "ses_parent",
    receipt: "msg_done",
    terminal: 200,
    runID: "run_1",
  };
  const helperIdentity = {
    id: "ses_child",
    directory: "/repo",
    parentID: "ses_parent",
    delivered: receipt,
  };
  const stubVerdict = supervision.session(
    identityMetadataStub(helperIdentity, 200),
    0,
    200,
  );
  assertEquals(stubVerdict.unseen, false);
  assertEquals(stubVerdict.status, "none");
  assertEquals(
    restorableUnseenIdentity(supervision, helperIdentity, 0, 200, false),
    false,
  );
  assertEquals(
    restorableUnseenIdentity(
      supervision,
      { id: "ses_arch", directory: "/repo", archived: true },
      0,
      200,
      false,
    ),
    false,
  );
  assertEquals(
    restorableUnseenIdentity(
      supervision,
      { id: "ses_closed", directory: "/repo" },
      0,
      200,
      true,
    ),
    false,
  );
  assertEquals(
    restorableUnseenIdentity(
      supervision,
      { id: "ses_root", directory: "/repo" },
      0,
      200,
      false,
    ),
    true,
  );
});

Deno.test("EntityStates keeps project lamps aligned with visible tasks and delivered helpers do not warm transcripts", () => {
  const supervision = new SessionSupervision();
  const index = new SessionIndex();
  let closed = false;
  const states = new EntityStates(
    supervision,
    index,
    () => {},
    undefined,
    undefined,
    () => undefined,
    (id) =>
      id === "root"
        ? {
          kind: "assigned",
          taskID: "t1",
          taskDirectory: "/repo",
          rootID: "root",
        }
        : { kind: "unassigned", rootID: id },
    (id) => index.getMetadata(id)?.directory,
    (id) => id === "t1" && closed,
  );
  states.project("/repo", ["/repo"]);
  const deliveredChild: SessionMetadata = {
    ...sampleChild("child", "root"),
    activity: {
      terminal: 200,
      runID: "run_1",
      outcome: "succeeded",
      delivered: {
        parentID: "root",
        receipt: "msg_done",
        terminal: 200,
        runID: "run_1",
      },
    },
  };
  index.upsertMetadata(deliveredChild);
  states.member("child", "/repo");
  states.session(deliveredChild, 0, 200);
  const childState = states.get(entityKey("session", "child"))!;
  assertEquals(childState.state, "none");
  assertEquals(childState.counts.unseen, 0);
  assertEquals(entityRetainsTranscript(childState), false);
  assertEquals(states.get(entityKey("project", "/repo"))?.state, "none");

  const root: SessionMetadata = {
    id: "root",
    directory: "/repo",
    projectID: "p",
    title: "Task root",
    timeCreated: 1,
    timeUpdated: 100,
    archived: false,
    status: "idle",
    activity: { terminal: 100, outcome: "succeeded" },
    attention: emptyAttention,
  };
  index.upsertMetadata(root);
  states.member("root", "/repo");
  states.session(root, 0, 100);
  assertEquals(states.get(entityKey("project", "/repo"))?.state, "finished");
  assertEquals(
    states.get(entityKey("project", "/repo"))?.counts.unseen,
    1,
  );

  // Closing the task clears the project's yellow finish lamp.
  closed = true;
  states.membershipChanged(["root"]);
  assertEquals(states.get(entityKey("project", "/repo"))?.state, "none");
  assertEquals(
    states.get(entityKey("project", "/repo"))?.counts.unseen,
    0,
  );
  assertEquals(
    checkoutContribution(
      {
        counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
        dependencies: 0,
        graced: 0,
        requests: [],
      },
      true,
    ).counts,
    { blocked: 0, working: 0, finished: 0, unseen: 0 },
  );

  // An active undelivered unseen root still produces yellow via restoredFinish.
  states.restoredFinish("idle-root", "/repo");
  states.checkout("/repo", 0);
  assertEquals(states.get(entityKey("project", "/repo"))?.state, "finished");
  assertEquals(
    states.get(entityKey("project", "/repo"))?.counts.unseen,
    1,
  );
});

Deno.test("persistedProjectIdentities preserves parentID and archived from digest_sessions", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE digest_sessions (
    id TEXT PRIMARY KEY,
    directory TEXT,
    project_id TEXT,
    parent_id TEXT,
    archived INTEGER,
    deleted_at INTEGER
  );
  INSERT INTO digest_sessions VALUES
    ('root', '/repo', 'p', NULL, 0, NULL),
    ('child', '/repo', 'p', 'root', 0, NULL),
    ('arch', '/repo', 'p', NULL, 1, NULL);`);
  const rows = await persistedProjectIdentities(
    db,
    ["root", "child", "arch"],
    10,
    () => Promise.resolve([]),
  );
  assertEquals(rows, [
    { id: "root", directory: "/repo", projectID: "p" },
    { id: "child", directory: "/repo", projectID: "p", parentID: "root" },
    { id: "arch", directory: "/repo", projectID: "p", archived: true },
  ]);
});

Deno.test("sessionCheckoutFinishBucket classifies open tasks, discovered tabs, closed tasks, and unlisted sessions", () => {
  assertEquals(
    sessionCheckoutFinishBucket({ key: "task/t1" }, false),
    "direct",
  );
  assertEquals(
    sessionCheckoutFinishBucket({ key: "task/t1", closed: true }, false),
    "suppressed",
  );
  assertEquals(
    sessionCheckoutFinishBucket({ key: "session/r1" }, true),
    "direct",
  );
  assertEquals(
    sessionCheckoutFinishBucket({ key: "pending/s1" }, false),
    "unlisted",
  );
  assertEquals(sessionCheckoutFinishBucket(undefined, false), "unlisted");
});

Deno.test("unlisted historical finishes do not color projects with open grey tasks yellow, while open yellow tasks and 0-task idle projects still show finished", () => {
  const supervision = new SessionSupervision();
  const index = new SessionIndex();
  const states = new EntityStates(
    supervision,
    index,
    () => {},
    undefined,
    undefined,
    () => undefined,
    (id) => {
      if (id === "open-grey" || id === "open-yellow") {
        return {
          kind: "assigned",
          taskID: id === "open-grey" ? "t-grey" : "t-yellow",
          taskDirectory: "/with-tasks",
          rootID: id,
        };
      }
      if (id === "unlisted-hist") return undefined;
      return { kind: "unassigned", rootID: id };
    },
    (id) => index.getMetadata(id)?.directory,
    () => false,
  );
  states.project("/with-tasks", ["/with-tasks"]);
  states.project("/idle", ["/idle"]);

  // 1. Project with an open grey task + unlisted historical finished session -> "none".
  const greyTaskRoot: SessionMetadata = {
    id: "open-grey",
    directory: "/with-tasks",
    projectID: "p1",
    title: "Open grey task",
    timeCreated: 1,
    timeUpdated: 10,
    archived: false,
    status: "idle",
    attention: emptyAttention,
  };
  index.upsertMetadata(greyTaskRoot);
  states.member("open-grey", "/with-tasks");
  states.session(greyTaskRoot, 0, 0);
  assertEquals(states.get(entityKey("project", "/with-tasks"))?.state, "none");

  const unlistedFinished: SessionMetadata = {
    id: "unlisted-hist",
    directory: "/with-tasks",
    projectID: "p1",
    title: "Unlisted historical finish",
    timeCreated: 1,
    timeUpdated: 100,
    archived: false,
    status: "idle",
    activity: {
      terminal: 100,
      terminalOrigin: "historical",
      outcome: "succeeded",
    },
    attention: emptyAttention,
  };
  index.upsertMetadata(unlistedFinished);
  states.member("unlisted-hist", "/with-tasks");
  states.session(unlistedFinished, 0, 100);
  assertEquals(states.get(entityKey("project", "/with-tasks"))?.state, "none");
  assertEquals(
    states.get(entityKey("project", "/with-tasks"))?.counts.unseen,
    0,
  );

  // Pre-hydration restoredFinish on a checkout with open tasks also does not inject yellow.
  assertEquals(states.restoredFinish("phantom-restored", "/with-tasks"), []);
  states.checkout("/with-tasks", 0);
  assertEquals(states.get(entityKey("project", "/with-tasks"))?.state, "none");

  // Live working state on the unlisted session is NEVER hidden.
  const unlistedWorking: SessionMetadata = {
    ...unlistedFinished,
    status: "busy",
    activity: {
      ...unlistedFinished.activity,
      work: { keys: ["run_live"], fresh: true },
    },
  };
  index.upsertMetadata(unlistedWorking);
  states.session(unlistedWorking, 0, 100);
  assertEquals(
    states.get(entityKey("project", "/with-tasks"))?.state,
    "working",
  );
  index.upsertMetadata(unlistedFinished);
  states.session(unlistedFinished, 0, 100);
  assertEquals(states.get(entityKey("project", "/with-tasks"))?.state, "none");

  // 2. Project with an open yellow task STILL shows "finished".
  const yellowTaskRoot: SessionMetadata = {
    id: "open-yellow",
    directory: "/with-tasks",
    projectID: "p1",
    title: "Open yellow task",
    timeCreated: 2,
    timeUpdated: 300,
    archived: false,
    status: "idle",
    activity: { terminal: 300, outcome: "succeeded" },
    attention: emptyAttention,
  };
  index.upsertMetadata(yellowTaskRoot);
  states.member("open-yellow", "/with-tasks");
  states.session(yellowTaskRoot, 0, 300);
  assertEquals(
    states.get(entityKey("project", "/with-tasks"))?.state,
    "finished",
  );
  assertEquals(
    states.get(entityKey("project", "/with-tasks"))?.counts.unseen,
    1,
  );

  // 3. Idle project with 0 tasks + unseen root session STILL shows { status: "finished", unseen: 1 }.
  states.restoredFinish("idle-unseen", "/idle");
  states.checkout("/idle", 0);
  assertEquals(states.get(entityKey("project", "/idle"))?.state, "finished");
  assertEquals(states.get(entityKey("project", "/idle"))?.counts.unseen, 1);
});
