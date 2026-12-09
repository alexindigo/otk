// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { assertServingTurn, runServingTurn } from "@otk/harness";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { tempDir, test } from "../../support/resources.ts";
import type { StartupHistoryCommit } from "../../../core/storage/startup-history-plan.ts";

test("startup publication commits all first claims in one transaction and republishes unchanged rows without a write", async () => {
  const db = new OtkDb(await tempDir("start-"), [
    sessionOwnersMigrations,
    finishesMigrations,
  ], {
    busyms: 0,
  });
  try {
    const owners = new OwnershipMap(new SessionOwners(db), () => {});
    const scope = (id: string) =>
      owners.scope({
        instanceID: id,
        generation: 1,
        active: () => true,
      });
    scope("other").claim("foreign");
    const index = new IndexStore();
    const finishes = new Finishes(db);
    index.batchStartupFinishes((rows) => {
      const known = finishes.tokens();
      const changed = rows.filter(({ id }) => !known[id]);
      if (changed.length) {
        return (tx) => {
          for (const { id } of changed) finishes.observe(id, 3, tx);
        };
      }
    });
    const view = index.scoped(scope("host"));
    let transactions = 0;
    const write: typeof db.write = db.write.bind(db);
    db.write = (run, tx) => {
      if (!tx) transactions++;
      return write(run, tx);
    };
    const publish = () => {
      for (const id of ["first", "second", "foreign"]) {
        view.upsertMetadata({
          id,
          title: id,
          directory: "/startup",
          projectID: "startup",
          archived: false,
          attention: {
            permissions: 0,
            questions: 0,
            childPermissions: 0,
            childQuestions: 0,
          },
          status: "idle",
          timeCreated: 1,
          timeUpdated: 2,
        });
      }
    };
    const packet = () =>
      runServingTurn(() => ({ joined: view.startupPacket(publish) }));
    await packet();
    assertEquals(transactions, 1);
    assertEquals(index.snapshotEntries().map(({ id }) => id), [
      "first",
      "second",
    ]);
    assertEquals(finishes.tokens(), { first: 3, second: 3 });
    await packet();
    assertEquals(transactions, 1);
  } finally {
    db.close();
  }
});

test("history index publication joins the writer acknowledgement and preserves concurrent live metadata", async function joinHistoryAck() {
  const index = new IndexStore();
  const result = Promise.withResolvers<StartupHistoryCommit>();
  const signals: number[] = [];
  const known = new Map<string, string>();
  let writes = 0;
  const view = index.scoped({
    active: () => true,
    instanceID: "host",
    generation: 1,
    owns: (id) => known.get(id) === "host",
    allows: () => true,
    claim: () => true,
  });
  index.batchAcknowledgedHistory({
    owner: (id) => known.get(id),
    terminal: () => 7,
    write() {
      writes++;
      return result.promise;
    },
    apply(value) {
      assertServingTurn();
      for (const id of value.claimed) known.set(id, "host");
    },
    observeCommit(timing) {
      signals.push(timing.commitMs);
    },
  });
  const historical = {
    id: "first",
    title: "history",
    directory: "/seed",
    projectID: "seed",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 2,
    activity: { terminal: 7 },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  } as const;
  const packet = () =>
    runServingTurn(() => ({
      pending: view.startupPacket(() => view.upsertMetadata(historical), 8),
    }));
  const { pending } = await packet();
  assertEquals(writes, 1);
  assertEquals(index.getMetadata("first"), undefined);
  assertEquals(known.size, 0);
  view.upsertMetadata({ ...historical, title: "live change", timeUpdated: 8 });
  result.resolve({
    value: {
      accepted: [0],
      claimed: ["first"],
      conflicts: [],
      terminals: [{ id: "first", terminal: 7 }],
    },
    timing: { workerMs: 190, commitMs: 180 },
  });
  await pending;
  assertEquals(index.getMetadata("first")?.title, "live change");
  assertEquals(known.get("first"), "host");
  assertEquals(signals, [180]);
  await (await packet()).pending;
  assertEquals(writes, 1);
});
