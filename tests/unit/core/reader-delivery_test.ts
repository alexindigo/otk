// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFact, SessionID } from "@otk/contract";
import { assertEquals } from "@std/assert";
import { readerDeliveryPatch } from "../../../core/digest/provider-reader.ts";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { sessionFactToMetadata } from "../../../core/reports/bridge.ts";
import { cfg } from "../../support/config.ts";

Deno.test("A10 delivery changes only the matching indexed terminal", function testReaderDeliveryProjection() {
  const index = new IndexStore();
  const digest = new InstanceDigest(
    { id: "reader-delivery", digestStatePath: "unused" },
    { provider: "test", managedReader: true, policy: cfg().digest },
    function diagnostic() {},
  );
  digest.bindIndex(index);
  const parentID = "tstv1-parent" as SessionID;
  const id = "tstv1-child" as SessionID;
  const missing = "tstv1-missing" as SessionID;
  const receipt = { parentID, receipt: "receipt", runID: "m1", terminal: 3 };
  const child: SessionFact = {
    id,
    parentID,
    workspace: { kind: "directory", path: "/work" },
    title: "Child",
    created: 1,
    updated: 3,
    activity: {
      session: id,
      state: "ended",
      terminal: { terminal: 3, runID: "m1" },
    },
  };
  function publish(facts: SessionFact[]): void {
    const rows = facts.map(sessionFactToMetadata);
    for (const row of rows) {
      if (row.activity) delete row.activity.delivered;
    }
    digest.bridge.options.metadata!(rows, true, readerDeliveryPatch(facts));
  }
  publish([{ ...child, activity: { ...child.activity!, delivered: receipt } }]);
  assertEquals(index.getMetadata(id)?.activity?.delivered, receipt);

  publish([child]);
  assertEquals(index.getMetadata(id)?.activity?.delivered, receipt);

  function withdrawal(session: SessionID): SessionFact {
    return {
      id: session,
      activity: { session, state: "idle", withdrawn: ["delivered"] },
    };
  }
  publish([withdrawal(id), withdrawal(missing)]);
  const current = index.getMetadata(id);
  assertEquals(current?.title, "Child");
  assertEquals(current?.activity?.terminal, 3);
  assertEquals(current?.activity?.delivered, undefined);
  assertEquals(index.getMetadata(missing), undefined);

  const newer: SessionFact = {
    ...child,
    updated: 5,
    activity: {
      ...child.activity!,
      terminal: { terminal: 5, runID: "m2", origin: "live" },
    },
  };
  index.upsertMetadata(sessionFactToMetadata(newer));
  publish([{ ...child, activity: { ...child.activity!, delivered: receipt } }]);
  assertEquals(index.getMetadata(id)?.activity?.runID, "m2");
  assertEquals(index.getMetadata(id)?.activity?.delivered, undefined);

  const removeObserver = index.observe(
    function retireChildOnParent({ id: updated }) {
      if (updated !== parentID) return;
      index.applyDigest({
        id,
        revision: 1,
        summary: { state: "digesting", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: { at: 6, how: "provider" },
      });
    },
  );
  try {
    publish([
      { id: parentID, workspace: child.workspace },
      {
        ...newer,
        activity: {
          ...newer.activity!,
          delivered: { ...receipt, runID: "m2", terminal: 5 },
        },
      },
    ]);
    assertEquals(index.get(id)?.deleted?.at, 6);
    assertEquals(index.getMetadata(id)?.activity?.delivered, undefined);
  } finally {
    removeObserver();
  }
});
