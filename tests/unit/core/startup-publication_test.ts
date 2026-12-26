// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { runServingTurn } from "@otk/harness";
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
    await db.close();
  }
});
