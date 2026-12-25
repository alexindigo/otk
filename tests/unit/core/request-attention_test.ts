// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { IndexEntry } from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type { SessionFormFact } from "../../../core/features/forms.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { RequestAttention } from "../../../core/features/request-attention.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

test("attentionOf confirms native permissions, retypes only matching inputs, and keeps strict finish cuts", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const index = new IndexStore();
  index.requestID = (session, kind, id) => `${session}:${kind}:${id}`;
  const seen = new Seen(db), finishes = new Finishes(db);
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen,
      finishes,
      templates: new ProjectTemplates(db),
    },
    index,
    "alice",
    () => Promise.resolve([]),
  );
  let forms: SessionFormFact[] = [], automatic = false;
  const owner = new RequestAttention(index, () => false, {
    approvalEnabled: () => automatic,
    sessionForms: () => forms,
    transcriptFinish: (id, after) => inbox.transcriptFinish(id, after),
  });
  const id = "asking";
  const row: IndexEntry = {
    id,
    title: "Asking",
    directory: "/p",
    projectID: "p",
    timeCreated: 1,
    timeUpdated: 2,
    status: "idle",
    archived: false,
    activityAuthority: "unknown",
    attention: {
      permissions: 1,
      questions: 1,
      childPermissions: 0,
      childQuestions: 0,
    },
    digest: { state: "digesting", revision: 0, turns: {} },
  };
  const form = (
    native: string,
    presentation?: "question",
  ): SessionFormFact => ({
    sessionID: id,
    id: index.requestID!(id, "form", native),
    presentation,
  });
  try {
    index.upsert(row);
    assertEquals(owner.attentionOf(id), []);
    const permissions = { keys: ["permission"], fresh: false };
    index.upsert({ ...row, activity: { permissions } });
    assertEquals(owner.attentionOf(id), []);
    const fresh = { ...permissions, fresh: true };
    index.upsert({ ...row, activity: { permissions: fresh } });
    assertEquals(owner.attentionOf(id), ["permission"]);
    index.upsert({
      ...row,
      activityAuthority: "stale",
      activity: { permissions: fresh },
    });
    assertEquals(owner.attentionOf(id), []);
    index.upsert({ ...row, activity: { permissions: fresh } });
    automatic = true;
    assertEquals(owner.attentionOf(id), []);

    const inputs = { keys: ["input"], fresh: true };
    index.upsert({ ...row, activity: { permissions: fresh, inputs } });
    assertEquals(owner.attentionOf(id), ["question"]);
    forms = [form("input", "question")];
    assertEquals(owner.attentionOf(id), ["question"]);
    forms = [form("different")];
    assertEquals(owner.attentionOf(id), ["question", "form"]);
    forms = [form("input")];
    assertEquals(owner.attentionOf(id), ["form"]);
    forms = [form("input"), form("typed", "question")];
    assertEquals(owner.attentionOf(id), ["question", "form"]);
    forms = [form("input")];
    index.upsert({
      ...row,
      activity: { inputs: { ...inputs, keys: ["input", "another"] } },
    });
    assertEquals(owner.attentionOf(id), ["question", "form"]);

    forms = [];
    index.upsert(row);
    finishes.observe(id, 200);
    seen.acknowledge("bob", id, 200);
    seen.acknowledge("alice", "other", 200);
    assertEquals(owner.attentionOf(id), []);
    assertEquals(owner.attentionOf(id, 200), []);
    assertEquals(owner.attentionOf(id, 199), ["finished"]);
    seen.acknowledge("alice", id, 200);
    assertEquals(owner.attentionOf(id, 199), []);
    finishes.observe(id, 201);
    assertEquals(owner.attentionOf(id, 200), ["finished"]);

    automatic = false;
    forms = [form("input")];
    index.upsert({ ...row, activity: { permissions: fresh, inputs } });
    index.applyDigest({
      id,
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 202, how: "provider" },
    });
    assertEquals(owner.attentionOf(id, 200), []);
  } finally {
    owner.close();
    inbox.close();
    db.close();
  }
});

test("C2: pre-hydration retainedTerminals and restoreUnseenProjects honor session_run_seen, and transcriptFinish derives from EntityStates", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const index = new IndexStore();
  const seen = new Seen(db), finishes = new Finishes(db), tasks = new Tasks(db);
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks,
      seen,
      finishes,
      templates: new ProjectTemplates(db),
    },
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    // Pre-hydration V2 run acknowledgement suppresses restoration and retainedTerminals.
    finishes.observe("v2-seen", 200);
    seen.acknowledge("alice", "v2-seen", 200, undefined, "run-1");
    finishes.observe("v2-newer", 300);
    seen.acknowledge("alice", "v2-newer", 200, undefined, "run-1");
    assertEquals(inbox.retainedTerminals(["v2-seen", "v2-newer"]), [
      "v2-newer",
    ]);
    await inbox.restoreUnseenProjects(
      "inst",
      [
        { id: "v2-seen", directory: "/p-seen", projectID: "p-seen" },
        { id: "v2-newer", directory: "/p-newer", projectID: "p-newer" },
      ],
      () => true,
    );
    assertEquals(inbox.summaries.values.get("/p-seen"), undefined);
    assertEquals(inbox.summaries.values.get("/p-newer")?.status, "finished");

    // transcriptFinish derives from EntityStates (respects archived, delivered, closed task, run-scoped seen).
    const baseEntry: IndexEntry = {
      id: "arch",
      title: "Archived",
      directory: "/p",
      projectID: "p",
      timeCreated: 1,
      timeUpdated: 2,
      status: "idle",
      archived: true,
      activityAuthority: "current",
      activity: { terminal: 200, outcome: "succeeded" },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
      digest: { state: "digesting", revision: 0, turns: {} },
    };
    index.upsert(baseEntry);
    finishes.observe("arch", 200);
    assertEquals(inbox.transcriptFinish("arch", 0), undefined);

    index.upsert({
      ...baseEntry,
      id: "delivered",
      parentID: "root-d",
      archived: false,
      activity: {
        terminal: 200,
        outcome: "succeeded",
        delivered: { parentID: "root-d", receipt: "r1", terminal: 200 },
      },
    });
    finishes.observe("delivered", 200);
    assertEquals(inbox.transcriptFinish("delivered", 0), undefined);

    const closedTask = tasks.create("/p", "Closed", ["closed-s"]);
    tasks.close(closedTask.id);
    index.upsert({
      ...baseEntry,
      id: "closed-s",
      archived: false,
      activity: { terminal: 200, outcome: "succeeded" },
    });
    finishes.observe("closed-s", 200);
    assertEquals(inbox.transcriptFinish("closed-s", 0), undefined);

    index.upsert({
      ...baseEntry,
      id: "v2-live",
      archived: false,
      activity: { terminal: 200, runID: "run-live", outcome: "succeeded" },
    });
    finishes.observe("v2-live", 200);
    assertEquals(inbox.transcriptFinish("v2-live", 199), 200);
    assertEquals(inbox.transcriptFinish("v2-live", 200), undefined);
    let markNotified = 0;
    const stopMarks = inbox.observeTranscriptMarks(() => markNotified++);
    try {
      seen.acknowledge("alice", "v2-live", 200, undefined, "run-live");
      assertEquals(inbox.transcriptFinish("v2-live", 0), undefined);
      assertEquals(markNotified > 0, true);
    } finally {
      stopMarks();
    }
  } finally {
    inbox.close();
    db.close();
  }
});

test("C2: marks held before hydration need no store read and survive a restart", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const seen = new Seen(db), finishes = new Finishes(db);
  const open = () =>
    new InboxFeature(
      {
        projects: new Projects(db),
        tasks: new Tasks(db),
        seen,
        finishes,
        templates: new ProjectTemplates(db),
      },
      new IndexStore(),
      "alice",
      () => Promise.resolve([]),
    );
  let inbox = open();
  const prepare = db.connection.prepare.bind(db.connection);
  try {
    finishes.observe("early", 200);
    seen.acknowledge("alice", "early", 198);
    assertEquals(inbox.transcriptFinish("early", 199), 200);
    assertEquals(inbox.transcriptFinish("early", 200), undefined);
    const reads: string[] = [];
    db.connection.prepare = ((sql: string) => {
      if (/^\s*SELECT/i.test(sql)) reads.push(sql);
      return prepare(sql);
    }) as typeof db.connection.prepare;
    seen.acknowledge("alice", "early", 200, undefined, "run-1");
    assertEquals(inbox.transcriptFinish("early", 199), undefined);
    assertEquals(reads, []);
    db.connection.prepare = prepare;
    inbox.close();
    inbox = open();
    assertEquals(inbox.transcriptFinish("early", 199), undefined);
    assertEquals(inbox.retainedTerminals(["early"]), []);
  } finally {
    db.connection.prepare = prepare;
    inbox.close();
    db.close();
  }
});
