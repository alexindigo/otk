// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { backup, DatabaseSync } from "node:sqlite";
import { openApplicationStore } from "../../core/application-store.ts";
import fixture from "../fixtures/reference-migration.json" with {
  type: "json",
};
import { FakeLlm } from "../support/fake-llm.ts";
import { nativeVersion } from "../support/native.ts";
import { startNative } from "../support/native-fixture.ts";
import { tempDir, withResources } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";

async function verifyUnmigratedStartup() {
  const native = await startNative(new FakeLlm());
  await native.createSession("Reference migration test");
  const copy = join(await tempDir("migration-native-witness-"), "native.db");
  {
    using source = new DatabaseSync(native.db, { readOnly: true });
    await backup(source, copy);
  }
  let oldID: string;
  {
    using witness = new DatabaseSync(copy);
    const row = witness.prepare(
      "SELECT id,directory,time_created FROM session_v2 LIMIT 1",
    ).get();
    assertExists(row);
    witness.exec(
      "DROP TABLE IF EXISTS session; CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,time_created INTEGER)",
    );
    witness.prepare("INSERT INTO session VALUES(?,?,?)").run(
      row.id,
      row.directory,
      row.time_created,
    );
    oldID = fixture.sourceID.slice(0, -fixture.nativeID.length) + row.id;
  }
  const app = await SidecarTest.start(native, { harness: { db: copy } }, {
    beforeStart: async function seedReference(state) {
      const store = openApplicationStore(state, { busyms: 0 });
      try {
        store.connection.prepare(
          "INSERT INTO session_seen(user,session,time) VALUES('local',?,1)",
        ).run(oldID);
      } finally {
        await store.close();
      }
    },
  });
  using observed = new DatabaseSync(join(app.statePath, "otk.db"), {
    readOnly: true,
  });
  assertEquals(
    observed.prepare("SELECT session FROM session_seen").get()?.session,
    oldID,
  );
  assertEquals(
    observed.prepare("SELECT name FROM session_reference_upgrades").all(),
    [],
  );
}

Deno.test({
  name: "startup leaves a natively proven old reference unchanged",
  ignore: !nativeVersion.startsWith("2."),
  fn: function startupLeavesReference() {
    return withResources(
      "unmigrated references at startup",
      verifyUnmigratedStartup,
    );
  },
});
