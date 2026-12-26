// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { selectedNative } from "../support/native-testing.ts";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import { SidecarTest } from "../support/sidecar.ts";
import { tempDir, test } from "../support/resources.ts";

test("fresh OTK serves HTTP without probing a malformed native registration", async function testNoAdapterStartup() {
  const root = await tempDir("adapter-startup-");
  const home = join(root, "home");
  const state = join(root, "native");
  const record = join(state, composition.hostServiceRecord);
  await Deno.mkdir(dirname(record), { recursive: true });
  await Deno.writeTextFile(record, "invalid JSON");
  await Deno.mkdir(join(root, "tmp"));
  const app = await SidecarTest.start({
    root,
    directory: root,
    db: "",
    url: "http://127.0.0.1:1",
    discoveryEnv: { XDG_STATE_HOME: state, XDG_DATA_HOME: join(root, "data") },
  }, {
    harness: { type: "auto" },
    adapters: { override: false },
  }, { home });
  const response = await fetch(`${app.url}/api/health`);
  assertEquals(response.ok, true);
  assertEquals((await response.json()).harness.kind, "none");
});

test("an existing host owner enables only its adapter on the first unlocked startup", async function upgradeHostOwner() {
  const native = await selectedNative();
  const session = await native.createSession("Before adapter settings");
  const [v1, v2] = composition.hostKinds;
  const kind = native.kind === composition.hostV2RuntimeKind ? v2 : v1;
  const app = await SidecarTest.start(
    native,
    { adapters: { override: false } },
    {
      async beforeStart(statePath) {
        const db = new OtkDb(statePath, [sessionOwnersMigrations], {
          busyms: 5000,
        });
        try {
          new SessionOwners(db).claim("host", [session.id], 1);
        } finally {
          await db.close();
        }
      },
    },
  );
  assertEquals(
    (await (await fetch(`${app.url}/api/health`)).json()).harness.kind,
    native.kind,
  );
  async function turnOffAfterUpgrade() {
    const db = new OtkDb(app.statePath, [adapterSettingsMigrations], {
      busyms: 5000,
    });
    try {
      const settings = new AdapterSettingsStore(db);
      assertEquals(
        settings.list(),
        new Map([[v1, kind === v1], [v2, kind === v2], [
          composition.secondary.kind,
          false,
        ]]),
      );
      settings.set(kind, false, 2);
    } finally {
      await db.close();
    }
    return Promise.resolve();
  }
  await app.restart(turnOffAfterUpgrade);
  assertEquals(
    (await (await fetch(`${app.url}/api/health`)).json()).harness.kind,
    "none",
  );
});
