// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  OtkDb,
  profileInstancesMigrations,
  ProfileInstancesStore,
} from "@otk/store";

Deno.test("each profile slot keeps its own opaque instance ID across reload", async function persistentInstanceIDs() {
  const directory = await Deno.makeTempDir();
  const options = { busyms: 5000 };
  try {
    const db = new OtkDb(directory, [profileInstancesMigrations], options);
    let first!: string;
    try {
      const instances = new ProfileInstancesStore(db);
      first = instances.instanceFor("one", "first");
      assertEquals(instances.instanceFor("one", "first"), first);
      const second = instances.instanceFor("one", "second");
      const third = instances.instanceFor("two", "first");
      assertNotEquals(first, second);
      assertNotEquals(first, third);
      assertNotEquals(second, third);
      assertEquals(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          .test(first),
        true,
      );
    } finally {
      await db.close();
    }
    const reopened = new OtkDb(
      directory,
      [profileInstancesMigrations],
      options,
    );
    try {
      assertEquals(
        new ProfileInstancesStore(reopened).instanceFor("one", "first"),
        first,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
