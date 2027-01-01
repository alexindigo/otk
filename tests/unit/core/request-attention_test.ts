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

Deno.test("ReportedRequestAttention stage, project, and widened reproject handle direct and ancestor rows without intermediate upserts", () => {
  const index = new IndexStore();
  const parentID = "tstv1-parent";
  const childID = "tstv1-child";
  const baseRow = (id: string, parentID?: string): IndexEntry => ({
    id,
    ...(parentID ? { parentID } : {}),
    title: id,
    directory: "/work",
    projectID: "p",
    timeCreated: 1,
    timeUpdated: 2,
    status: "idle",
    archived: false,
    activityAuthority: "current",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    digest: { state: "digesting", revision: 0, turns: {} },
  });
  index.upsert(baseRow(parentID));
  index.upsert(baseRow(childID, parentID));

  const reported = new RequestAttention.Reported(index);
  reported.recordAuthority(parentID, "current");
  reported.recordAuthority(childID, "current");

  // Track writes to verify stage() and project() emit zero index writes.
  let writes = 0;
  const stop = index.observe(() => {
    writes++;
  });
  try {
    const affected = reported.stage(childID, {
      permissions: ["perm-1"],
      inputs: ["q-1"],
      permissionsFresh: true,
      inputsFresh: true,
    });
    assertEquals(writes, 0, "stage() must not emit index writes");
    assertEquals(affected, new Set([childID, parentID]));

    const projectedChild = reported.project(index.getMetadata(childID)!);
    const projectedParent = reported.project(index.getMetadata(parentID)!);
    assertEquals(writes, 0, "project() must compute in memory without writes");
    assertEquals(projectedChild.attention.permissions, 1);
    assertEquals(projectedChild.attention.questions, 1);
    assertEquals(projectedChild.activityAuthority, "current");
    assertEquals(projectedParent.attention.childPermissions, 1);
    assertEquals(projectedParent.attention.childQuestions, 1);
    assertEquals(projectedParent.activityAuthority, "current");

    // Stage unknown freshness on child + streamClosed on both, then project -> unknown directly.
    reported.streamClosed(parentID);
    reported.streamClosed(childID);
    const retired = reported.stage(childID, {
      permissions: ["perm-1"],
      inputs: [],
      permissionsFresh: false,
      inputsFresh: false,
    });
    assertEquals(retired, new Set([childID, parentID]));
    assertEquals(writes, 0);
    const staleChildBase = {
      ...index.getMetadata(childID)!,
      activityAuthority: "stale" as const,
    };
    const staleParentBase = {
      ...index.getMetadata(parentID)!,
      activityAuthority: "stale" as const,
    };
    assertEquals(reported.project(staleChildBase).activityAuthority, "unknown");
    assertEquals(
      reported.project(staleParentBase).activityAuthority,
      "unknown",
    );

    // Widened reproject(parent) restores ancestor child counts & unknown authority
    // even though parent has no direct #requests entry.
    index.upsertMetadata({
      ...index.getMetadata(parentID)!,
      activityAuthority: "current",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    reported.reproject(parentID);
    const restoredParent = index.getMetadata(parentID)!;
    assertEquals(restoredParent.attention.childPermissions, 1);
    assertEquals(restoredParent.activityAuthority, "unknown");

    // Removing the last request-bearing child deletes the parent's #child entry
    // while keeping parentID in affected; project(..., { affected: true }) must
    // still reset stale childPermissions/childQuestions back to 0 in memory,
    // while leaving unaffected rows untouched.
    const cleared = reported.stage(childID, undefined);
    assertEquals(cleared, new Set([childID, parentID]));
    const staleParentRow = {
      ...index.getMetadata(parentID)!,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 1,
        childQuestions: 2,
      },
    };
    const withoutAffected = reported.project(staleParentRow);
    assertEquals(withoutAffected, staleParentRow);
    const withAffected = reported.project(staleParentRow, { affected: true });
    assertEquals(withAffected.attention.childPermissions, 0);
    assertEquals(withAffected.attention.childQuestions, 0);
  } finally {
    stop();
  }
});
