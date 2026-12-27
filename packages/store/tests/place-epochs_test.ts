// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, placeEpochsMigrations, PlaceEpochsStore } from "@otk/store";

Deno.test("place epochs record only distinct start markers and survive reopening OTK", async function durablePlaceEpochs() {
  const directory = await Deno.makeTempDir();
  const options = { busyms: 5000 };
  try {
    const db = new OtkDb(directory, [placeEpochsMigrations], options);
    try {
      const epochs = new PlaceEpochsStore(db);
      assertEquals(epochs.get("one"), undefined);
      assertEquals(epochs.record("one", "id@start"), 1);
      assertEquals(epochs.record("one", "id@start"), 1);
      assertEquals(epochs.record("two", "id@start"), 1);
    } finally {
      await db.close();
    }
    const reopened = new OtkDb(directory, [placeEpochsMigrations], options);
    try {
      const epochs = new PlaceEpochsStore(reopened);
      assertEquals(epochs.get("one"), 1);
      assertEquals(epochs.record("one", "id@start"), 1);
      assertEquals(epochs.record("one", "id@later"), 2);
      assertEquals(epochs.record("one", "replacement@later"), 3);
      assertEquals(epochs.get("two"), 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
