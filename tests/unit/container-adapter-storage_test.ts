// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  Adapter,
  Context,
  Registration,
  SessionCodes,
} from "@otk/contract";
import type { HarnessSink } from "@otk/harness";
import {
  CatalogSnapshots,
  catalogSnapshotsMigrations,
  OtkDb,
  pluginStorageMigrations,
  PluginStore,
} from "@otk/store";
import { containerAdapterContext } from "../../main.ts";
import { directoryCatalogSnapshots } from "../../core/reports/catalog-snapshots.ts";
import { hostContractAdapter } from "../../core/reports/host.ts";
import { TranscriptPublication } from "../../core/transcript-publication.ts";

function noopSink(): HarnessSink {
  return {
    connection() {},
    content() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    bootstrapComplete() {},
    invalidate() {},
  };
}

Deno.test("containerAdapterContext forwards late-bound host storage and catalogSnapshots ports", async () => {
  const dir = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "otk-container-storage-",
  });
  const db = new OtkDb(dir, [
    pluginStorageMigrations,
    catalogSnapshotsMigrations,
  ], { busyms: 5000 });
  const pluginStorage = new PluginStore(db);
  const catalogSnapshots = new CatalogSnapshots(db);
  const instanceID = "d8d24d9c-28c6-4290-aa88-897db4c87114";
  const descriptor = { id: instanceID };
  const logs: string[] = [];

  let captured: Context | undefined;
  const registration = {
    core: 1,
    kind: "fixture-secondary",
    displayName: "Fixture Secondary",
    description: "Generic secondary adapter fixture for storage wiring tests.",
    sessionCodes: { mint: "fx001", accept: ["fx001"] } as SessionCodes,
    check: () => Promise.resolve({ state: "present" as const }),
    create(context: Context): Adapter {
      captured = context;
      return {
        start: async (_input, call) => {
          await context.storage!.put(
            { key: "catalogs.directory.config", value: '{"ready":true}' },
            call,
          );
          context.catalogSnapshots?.save({
            directory: "/workspace",
            kind: "agents",
            value: [{
              id: "default",
              name: "Default",
              primary: true,
              mention: false,
            }],
          });
          context.report.status({ state: "connected" });
          return {};
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          identities: () => Promise.resolve({ items: [] }),
          get: () => Promise.reject(new Error("unused")),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
      };
    },
  } satisfies Registration;

  try {
    const hosted = hostContractAdapter({
      registration,
      environment: () => ({ id: instanceID, epoch: 1, facets: {} }),
      settings: {},
      publication: new TranscriptPublication({
        replayops: 32,
        replaybytes: 16 * 1024,
      }),
      adapter(report, ports) {
        return registration.create(
          containerAdapterContext(instanceID, report, ports, (text) => {
            logs.push(text);
          }),
        );
      },
      bridgeDeps: {
        recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
        now: () => 1000,
        diagnostic() {},
      },
    });
    // Exact prepareInstance / installStorage sequence from application.ts:293-299.
    hosted.storage?.(pluginStorage.scopeInstance(descriptor));
    hosted.catalogSnapshots?.(
      directoryCatalogSnapshots(catalogSnapshots, descriptor.id),
    );

    try {
      await hosted.core.start(noopSink());
      assertEquals(captured?.instanceID, instanceID);
      const stored = pluginStorage.scopeInstance(descriptor).get(
        "catalogs.directory.config",
      );
      assertEquals(stored, '{"ready":true}');
      const snapshot = catalogSnapshots.read(
        instanceID,
        "/workspace",
        "agents",
      );
      assertEquals(
        snapshot,
        '[{"id":"default","name":"Default","primary":true,"mention":false}]',
      );
      captured?.log({ text: "wired" });
      assertEquals(logs, ["wired"]);
    } finally {
      await hosted.core.stop();
    }
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
