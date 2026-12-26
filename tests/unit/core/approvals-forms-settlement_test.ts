// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type FormAnswer,
  type FormRequest,
  type FormsCapability,
  type ServerFrame,
  shouldApplyFormsPendingRevision,
} from "@otk/protocol";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import {
  hasUnpublishedApprovalEntries,
  PermissionFeature,
} from "../../../core/features/approvals.ts";
import { FormsFeature } from "../../../core/features/forms.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

const formRequest = (id: string, title: string): FormRequest => ({
  id,
  owner: { kind: "location", directory: "/repo" },
  directory: "/repo",
  title,
  fields: [{ key: "ok", type: "boolean", title: "OK" }],
});

test("Item #7a: scoped approvals emits snapshot to listeners when late-admitted index rows appear", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  const index = new IndexStore();
  const lateID = "tstv1-late";
  index.upsert({
    id: lateID,
    directory: "/repo",
    projectID: "proj-1",
    archived: false,
    title: "Late",
    timeCreated: 1,
    timeUpdated: 1,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  store.setAuto(lateID, true);
  const approvals = new PermissionFeature(store, index, undefined);
  const admitted = new Set<string>();
  const frames: ServerFrame[] = [];
  const view = () => ({
    epoch: 1,
    directory: "/repo",
    crumbs: [] as string[],
    rows: [...admitted],
  });
  const scoped = approvals.open(view, "sock-1", () => admitted);
  const stop = scoped.listen((frame) => frames.push(frame));
  try {
    // Initial snapshot has no admitted rows yet.
    const initial = await scoped.snapshot!();
    assertEquals(initial.t, "approvals");
    if (initial.t === "approvals") {
      assertEquals(initial.approvals.enabled, []);
      assertEquals(initial.approvals.decisions?.[lateID], undefined);
    }

    // Late admission adds lateID to this socket's scoped entries.
    admitted.add(lateID);
    scoped.entriesChanged?.([lateID]);

    assertEquals(
      frames.length,
      1,
      "entriesChanged for late-admitted row must emit a scoped approvals snapshot",
    );
    const emitted = frames[0];
    assertEquals(emitted.t, "approvals");
    if (emitted.t === "approvals") {
      assertEquals(emitted.approvals.enabled, [lateID]);
      assertEquals(emitted.approvals.decisions?.[lateID]?.enabled, true);
    }
  } finally {
    stop();
    approvals.close();
    await db.close();
  }
});

test("Item #7b server: FormsFeature versions forms.pending monotonically and refreshes ready partitions on add", async () => {
  let requests: FormRequest[] = [formRequest("f1", "Initial pending")];
  let notify = () => {};
  const capability: FormsCapability = {
    list: () => Promise.resolve(requests),
    reply: (_id: string, _answer: FormAnswer) => Promise.resolve(),
    cancel: () => Promise.resolve(),
    watch: (listener) => {
      notify = listener;
      return () => {};
    },
  };
  const feature = new FormsFeature(capability, (error) => {
    throw error;
  });
  const frames: ServerFrame[] = [];
  const stop = feature.listen((frame) => frames.push(frame));
  try {
    // Even without calling snapshot(), ready partition refreshes initial forms.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assertEquals(feature.locations(), { "/repo": 1 });

    const snap1 = await feature.snapshot();
    assertEquals(snap1.t, "forms.pending");
    const rev1 = (snap1 as { revision?: number }).revision;
    assert(
      typeof rev1 === "number" && rev1 > 0,
      `expected positive numeric revision on forms.pending, got ${rev1}`,
    );

    requests = [formRequest("f1", "Initial pending"), formRequest("f2", "New")];
    notify();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const pushed = frames.at(-1);
    assert(pushed && pushed.t === "forms.pending");
    const rev2 = (pushed as { revision?: number }).revision;
    assert(
      typeof rev2 === "number" && rev2 > rev1,
      `expected revision > ${rev1}, got ${rev2}`,
    );
  } finally {
    stop();
    feature.close();
  }
});

test("hasUnpublishedApprovalEntries and shouldApplyFormsPendingRevision enforce admission and revision monotonicity", () => {
  assertEquals(
    hasUnpublishedApprovalEntries(new Set(["a", "b"]), new Set(["a"]), ["b"]),
    true,
  );
  assertEquals(
    hasUnpublishedApprovalEntries(new Set(["a", "b"]), new Set(["a", "b"]), [
      "b",
    ]),
    false,
  );
  assertEquals(shouldApplyFormsPendingRevision(undefined, 1), true);
  assertEquals(shouldApplyFormsPendingRevision(5, 5), true);
  assertEquals(shouldApplyFormsPendingRevision(5, 6), true);
  assertEquals(shouldApplyFormsPendingRevision(5, 4), false);
  assertEquals(shouldApplyFormsPendingRevision(5, undefined), true);
});
