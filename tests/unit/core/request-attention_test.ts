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
    await db.close();
  }
});
