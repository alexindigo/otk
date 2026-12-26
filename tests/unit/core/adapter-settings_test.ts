// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
  profileInstancesMigrations,
  ProfileInstancesStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  firstStartAdapterSettings,
  resolveAdapterEnabled,
} from "../../../core/adapter-settings.ts";
import { noHarness } from "../../../harness-selection.ts";

const kinds = ["first", "second", "third"] as const;
const unlocked = { override: false, enabled: [] };

Deno.test("the composition default exposes no adapter capabilities or session reads", async function testNoDefault() {
  const backend = noHarness;
  assertEquals(backend.capabilities, {});
  await assertRejects(
    () => backend.core.getSession("unowned"),
    Error,
    "No adapter is available here",
  );
  await backend.core.stop();
  backend.core.subscriptions("unowned", 1);
});

Deno.test("the composition default lists no sessions without a native source", async function testEmptyList() {
  assertEquals(await noHarness.core.listSessions({ directory: "/test" }), {
    items: [],
    older: null,
    generation: "none",
  });
});

Deno.test("adapter settings resolve configuration, then stored choices, then off", function testResolution() {
  const saved = new Map([["first", true], ["second", false]]);
  assertEquals(resolveAdapterEnabled("first", unlocked, saved), true);
  assertEquals(resolveAdapterEnabled("second", unlocked, saved), false);
  assertEquals(resolveAdapterEnabled("third", unlocked, saved), false);
  const override = { override: true, enabled: ["second"] };
  assertEquals(resolveAdapterEnabled("first", override, saved), false);
  assertEquals(resolveAdapterEnabled("second", override, saved), true);
  assertEquals(
    resolveAdapterEnabled("first", {
      override: true,
      enabled: [],
    }, saved),
    false,
  );
});

Deno.test("startup evidence uses distinct durable session owners and only occupied slots", async function testStoredEvidence() {
  const directory = await Deno.makeTempDir();
  const db = new OtkDb(directory, [
    sessionOwnersMigrations,
    profileInstancesMigrations,
  ], {
    busyms: 5000,
  });
  try {
    const owners = new SessionOwners(db);
    const profiles = new ProfileInstancesStore(db);
    const used = profiles.instanceFor("profile", "second");
    profiles.instanceFor("profile", "third");
    owners.claim("primary", ["s1", "s2"], 1);
    owners.claim(used, ["s3"], 2);
    assertEquals(owners.instances(), new Set(["primary", used]));
    assertEquals(
      profiles.occupiedSlots(owners.instances()),
      new Set(["second"]),
    );
    assertEquals(profiles.occupiedSlots(new Set()), new Set());
  } finally {
    await db.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("first start records only the supplied upgrade evidence and never seeds again", async function testFirstStart() {
  function evidence() {
    return Promise.resolve(new Set(["first", "third", "unregistered"]));
  }
  function unexpectedEvidence(): Promise<never> {
    return Promise.reject(new Error("The startup upgrade must not run twice"));
  }
  const directory = await Deno.makeTempDir();
  const db = new OtkDb(directory, [adapterSettingsMigrations], {
    busyms: 5000,
  });
  try {
    const store = new AdapterSettingsStore(db);
    const initial = await firstStartAdapterSettings(
      store,
      unlocked,
      kinds,
      evidence,
    );
    assertEquals(
      initial,
      new Map([
        ["first", true],
        ["second", false],
        ["third", true],
      ]),
    );
    store.set("first", false, 300);
    assertEquals(
      await firstStartAdapterSettings(
        store,
        unlocked,
        kinds,
        unexpectedEvidence,
      ),
      new Map([["first", false], ["second", false], ["third", true]]),
    );
  } finally {
    await db.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("first start with no session evidence persists all adapters off", async function testFreshStart() {
  function noEvidence() {
    return Promise.resolve(new Set<string>());
  }
  const directory = await Deno.makeTempDir();
  const db = new OtkDb(directory, [adapterSettingsMigrations], {
    busyms: 5000,
  });
  try {
    const store = new AdapterSettingsStore(db);
    const off = new Map(kinds.map(function disabled(kind) {
      return [kind, false];
    }));
    assertEquals(
      await firstStartAdapterSettings(
        store,
        { override: true, enabled: [] },
        kinds,
        noEvidence,
      ),
      new Map(),
    );
    assertEquals(store.list(), new Map());
    assertEquals(
      await firstStartAdapterSettings(store, unlocked, kinds, noEvidence),
      off,
    );
    assertEquals(store.list(), off);
  } finally {
    await db.close();
    await Deno.remove(directory, { recursive: true });
  }
});
