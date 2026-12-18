// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { UsageLedger } from "@otk/protocol";
import { type OtkDb, type TaskRecord, Tasks } from "@otk/store";
import { InstanceRegistry } from "../../core/instances.ts";
import { cfg, fixture } from "../support/config.ts";
import {
  inboxBrowserFixture,
  seedInboxBrowserFixture,
} from "../support/inbox-browser.ts";
import { test } from "../support/resources.ts";
import { publishUsage } from "../support/usage-summary.ts";
import { WsClient } from "../support/ws-client.ts";

test("inbox seed writer closes before serving the seeded task", async () => {
  let seedStore: OtkDb | undefined;
  let seedOpenDuringStartup: boolean | undefined;
  let task: TaskRecord | undefined;
  const f = await inboxBrowserFixture(
    await fixture(),
    [],
    {},
    undefined,
    (store, [entry]) => {
      seedStore = store;
      task = new Tasks(store).create(entry.directory, "Pre-start task", [
        entry.id,
      ]);
    },
    {
      capabilities: {},
      now: Date.now,
      instances(backend) {
        const harness = backend();
        // Both application compositions install this port before serving.
        harness.catalogSnapshots = () => {
          seedOpenDuringStartup = seedStore?.connection.isOpen;
        };
        return new InstanceRegistry({
          id: "standalone",
          kind: "external",
          pluginNamespace: "external",
          upgradeOwner: "standalone",
        }, harness);
      },
    },
  );
  assertEquals(seedOpenDuringStartup, false);
  const client = new WsClient(f.url);
  const { directory } = f.entries[0];
  await client.connect(directory);
  assertEquals(await client.rpc("tasks.list", { directory }), [task]);
});

test("inbox seed writer closes when initialization fails", async () => {
  let seedStore: OtkDb | undefined;
  const settings = cfg();
  settings.state.path = await fixture();
  await assertRejects(
    () =>
      seedInboxBrowserFixture(settings, (store) => {
        seedStore = store;
        throw new Error("Fixture initialization failed");
      }, []),
    Error,
    "Fixture initialization failed",
  );
  assertEquals(seedStore?.connection.isOpen, false);
});

test("awaited inbox fixture add publishes metadata before the usage consumer", async () => {
  const f = await inboxBrowserFixture(await fixture());
  const base = f.entries[0];
  const review = { ...base, id: "tstv1-post-start-review", title: "Review" };
  const discovered = { ...base, id: "tstv1-post-start-discovered" };

  await f.addPublished(review, discovered);
  publishUsage(f.app.index, new UsageLedger(review.id, []).snapshot());

  assertEquals(f.app.index.get(review.id)?.digest.state, "ready");
  assertEquals(f.app.index.get(discovered.id)?.title, discovered.title);
});
