// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import { startApplication } from "../../../application.ts";
import { openApplicationStore } from "../../../core/application-store.ts";
import {
  ConfigError,
  InstanceRegistry,
  loadServiceConfig,
} from "../../../core/mod.ts";
import { defaultsPath, fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

const kind = "storage-control";
const descriptor = { id: kind, kind };

test("startup upgrades the existing sidecar with empty held transcript tables", async () => {
  const { config } = loadServiceConfig({
    defaultsPath,
    env: { OTK_STATE_PATH: await fixture() },
  });
  const before = new OtkDb(
    config.state.path,
    [sessionOwnersMigrations],
    config.storage,
  );
  try {
    new SessionOwners(before).claim("host", ["existing"], 123);
  } finally {
    await before.close();
  }
  const db = openApplicationStore(config.state.path, config.storage);
  try {
    assertEquals(new SessionOwners(db).get("existing"), "host");
    assertEquals(
      db.connection.prepare("SELECT * FROM held_transcript_messages").all(),
      [],
    );
    assertEquals(
      db.connection.prepare("SELECT * FROM session_directory_generations")
        .all(),
      [],
    );
  } finally {
    await db.close();
  }
});

test("storage busy policy layers leaf overrides and reaches the user-data connection", async () => {
  const { config } = loadServiceConfig({
    defaultsPath,
    env: { OTK_STORAGE_BUSYMS: "7", OTK_STATE_PATH: await fixture() },
  });
  assertEquals(config.storage.busyms, 7);
  assertEquals(config.digest.busyms, 100);
  const db = openApplicationStore(config.state.path, config.storage);
  try {
    assertEquals(
      db.connection.prepare("PRAGMA busy_timeout").get()!.timeout,
      7,
    );
  } finally {
    await db.close();
  }
  assertEquals(
    loadServiceConfig({ defaultsPath, env: { OTK_STORAGE_BUSYMS: "0" } }).config
      .storage.busyms,
    0,
  );
  for (const value of ["-1", "1.5", "9007199254740992"]) {
    const error = assertThrows(
      () =>
        loadServiceConfig({ defaultsPath, env: { OTK_STORAGE_BUSYMS: value } }),
      ConfigError,
    );
    assertEquals(
      error.problems.some((problem) => problem.includes("OTK_STORAGE_BUSYMS")),
      true,
    );
  }
});

test("storage callback cancellation still fences feature composition", async () => {
  const { config } = loadServiceConfig({
    defaultsPath,
    env: { OTK_STATE_PATH: await fixture() },
  });
  const controller = new AbortController(),
    canceled = new DOMException("Canceled from storage", "AbortError");
  let storage: Parameters<NonNullable<Harness["storage"]>>[0] | undefined;
  let acquired = 0;
  const backend = {
    core: { kind },
    storage(port: NonNullable<typeof storage>) {
      storage = port;
      acquired++;
      controller.abort(canceled);
    },
  } as unknown as Harness;
  const pending = startApplication(
    config,
    new InstanceRegistry(descriptor, backend),
    "unused",
    {
      signal: controller.signal,
    },
  );
  assertStrictEquals(
    await pending.then(() => undefined, (error: unknown) => error),
    canceled,
  );
  assertEquals(acquired, 1);
  assertThrows(() => storage!.get("fixture"));
});
