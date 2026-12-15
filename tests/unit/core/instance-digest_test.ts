// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import type { Harness } from "@otk/harness";
import { opencodeV2DigestMigrations } from "@otk/harness-opencode-v2-server";
import {
  derivedValue,
  knownDerived,
  type SessionMetadata,
} from "@otk/protocol";
import {
  DigestDb,
  digestMigrations,
  DigestStore,
  OtkDb,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  bindInstanceDigests,
  InstanceDigest,
} from "../../../core/digest/runtime.ts";
import { write } from "../../../core/digest/storage.ts";
import { openInstanceStorage } from "../../../core/digest/reader-storage.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { cfg } from "../../support/config.ts";
import { digestWorkerFault } from "../../support/digest-worker-fault.ts";
import { waitFor } from "../../support/opencode.ts";
import { resources, tempDir, test } from "../../support/resources.ts";

const provider = "opencode-v2-server";
const hostKey = "opcv2-ses_host", otherKey = "opcv2-ses_other";
const turn = "msg_shared";
function entry(id: string, title: string): SessionMetadata {
  return {
    id,
    title,
    projectID: "project",
    directory: "/same-checkout",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

function seed(
  path: string,
  rows: { row: SessionMetadata; calls: number; deleted?: true }[],
) {
  const db = new DigestDb(
    path,
    [digestMigrations, opencodeV2DigestMigrations],
    { busyms: 50 },
  );
  try {
    const store = new DigestStore(db);
    for (const { row, calls, deleted } of rows) {
      const total = knownDerived(
        {
          calls,
          cost: 0,
          contextPeak: calls,
          tokens: {
            input: calls,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
        "fixture",
        7,
        true,
      );
      write(store, provider, row, {
        summary: { state: "ready", revision: 7, total },
        turns: { upsert: { [turn]: total }, remove: [] },
        deleted: deleted ? { at: 3, how: "provider" } : null,
      });
    }
  } finally {
    db.close();
  }
}

function harness(hydrate: NonNullable<Harness["core"]["hydrate"]>): Harness {
  return {
    core: {
      kind: provider,
      version: "2.2.6",
      hydrate,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => {
        throw new Error("unexpected get");
      },
      listChildren: () => {
        throw new Error("unexpected children");
      },
      listSessions: () => {
        throw new Error("unexpected list");
      },
      listMessages: () => {
        throw new Error("unexpected messages");
      },
      createSession: () => {
        throw new Error("unexpected create");
      },
    },
    capabilities: {},
  };
}

test("adapter and A10 storage share a namespace until the instance joins", async function testInstanceRecordsLifetime() {
  const descriptor = {
    id: "host",
    kind: "fixture-reader",
    digestStatePath: await tempDir("instance-records-"),
  };
  const digest = new InstanceDigest(descriptor, {
    provider: descriptor.kind,
    policy: cfg().digest,
  }, function diagnostic() {});
  const serving = digest.adapterStorage;
  const reader = openInstanceStorage(
    descriptor.digestStatePath,
    descriptor.kind,
  );
  const call = { signal: new AbortController().signal };
  try {
    await reader.storage.put(
      { key: "hydrated/id", value: { title: "native" } },
      call,
    );
    assertEquals(await serving.get({ key: "hydrated/id" }, call), {
      value: { title: "native" },
    });
    await digest.bridge.stop();
    await serving.put({ key: "records/settled", value: true }, call);
    assertEquals(await reader.storage.get({ key: "records/settled" }, call), {
      value: true,
    });
    await digest.stop();
    await assertRejects(function closed() {
      return serving.get({ key: "records/settled" }, call);
    });
  } finally {
    await digest.stop();
    reader.close();
  }
});

test("legacy digest files reopen through owner lanes; a same-codec worker crash leaves its peer running", async () => {
  const root = await tempDir("instance-digest-");
  const host = {
    id: "host",
    kind: provider,
    digestStatePath: join(root, "state"),
  };
  const other = {
    id: "other",
    kind: provider,
    digestStatePath: join(host.digestStatePath, "container-digests/other"),
  };
  const hostRow = entry(hostKey, "Legacy host digest"),
    otherRow = entry(otherKey, "Legacy Other digest");
  seed(host.digestStatePath, [{ row: hostRow, calls: 3 }]);
  // A duplicate already persisted in a private cache cannot replace the owner.
  seed(other.digestStatePath, [
    { row: otherRow, calls: 5 },
    { row: entry(hostKey, "Rogue digest"), calls: 99, deleted: true },
  ]);
  const db = new OtkDb(host.digestStatePath, [sessionOwnersMigrations], {
    busyms: 50,
  });
  resources().defer("ownership DB", () => db.close());
  const admissions: string[] = [],
    warnings: string[] = [],
    hydrated: string[][] = [],
    deletions: string[] = [];
  let failHostHydration = false;
  const diagnostic = (_level: string, message: string) =>
    warnings.push(message);
  const build = (descriptor: typeof host) =>
    new InstanceDigest(
      descriptor,
      {
        provider,
        native: {
          serviceFile: join(root, "missing.json"),
          db: join(root, "missing.db"),
          requestms: 100,
          attachments: cfg().attachments,
        },
        policy: { ...cfg().digest, retryms: 10 },
        deletionChanged: (id) => deletions.push(id),
      },
      diagnostic,
      { section() {}, admission: (id) => admissions.push(id) },
    );
  const failWorker = digestWorkerFault();
  const primary = build(host), secondary = build(other);
  const backend = (digest: InstanceDigest) =>
    harness(async (ids, signal) => {
      hydrated.push([digest.descriptor.id, ...ids]);
      if (failHostHydration && digest === primary) {
        throw new Error("Host hydration lost its serving worker");
      }
      await digest.bridge.hydrate(
        ids,
        signal ?? new AbortController().signal,
        true,
      );
    });
  const registry = new InstanceRegistry(host, backend(primary), primary);
  resources().defer("host runtime", () => registry.default.stop());
  const secondaryRuntime = registry.add(other, backend(secondary), secondary);
  resources().defer("other runtime", () => secondaryRuntime.stop());
  const alias = {
    ...other,
    id: "alias",
    digestStatePath: `${host.digestStatePath}/.`,
  };
  assertThrows(
    () => registry.add(alias, backend(primary), build(alias)),
    Error,
    "Digest directory already owned by host",
  );

  const index = new IndexStore(),
    owners = new OwnershipMap(new SessionOwners(db), diagnostic);
  const routed = bindInstanceDigests(registry, index, owners, diagnostic);
  for (
    const [runtime, row] of [[registry.default, hostRow], [
      secondaryRuntime,
      otherRow,
    ]] as const
  ) {
    assert(owners.scope(runtime.publication()).claim(row.id));
  }
  const signal = new AbortController().signal;
  const uncached = "opcv2-ses_uncached";
  assert(owners.scope(registry.default.publication()).claim(uncached));
  for (
    const [bridge, foreign] of [[primary.bridge, otherKey], [
      secondary.bridge,
      "opcv2-ses_absent",
    ]] as const
  ) {
    await bridge.hydrate([foreign], signal, true);
    assertEquals(index.get(foreign), undefined);
  }
  await routed.hydrate(
    [otherKey, "opcv2-ses_unknown", hostKey, uncached],
    signal,
  );
  assertEquals(hydrated, [], "Initial inbox baseline never opens native reads");
  assertEquals(index.get(hostKey)?.title, hostRow.title);
  assertEquals(index.get(otherKey)?.title, otherRow.title);
  assertEquals(index.get("opcv2-ses_unknown"), undefined);
  assertEquals(index.get(uncached), undefined);

  registry.default.inventoryComplete();
  secondaryRuntime.inventoryComplete();
  await waitFor(() => hydrated, (calls) => calls.length !== 0);
  assertEquals(hydrated.splice(0), [["host", uncached]]);
  await routed.hydrate([otherKey, "opcv2-ses_unknown", hostKey], signal);
  assertEquals(hydrated, [["other", otherKey], ["host", hostKey]]);
  const turns = (id: string) =>
    derivedValue(index.get(id)?.digest.turns[turn])?.calls;
  assertEquals([turns(hostKey), turns(otherKey)], [undefined, undefined]);
  const releaseHost = index.retainTurns(hostKey),
    releaseOther = index.retainTurns(otherKey);
  try {
    await waitFor(
      () => [turns(hostKey), turns(otherKey)],
      (value) => value[0] === 3 && value[1] === 5,
    );
    await secondary.bridge.hydrate([hostKey], signal, true);
    assertEquals([
      index.get(hostKey)?.title,
      turns(hostKey),
      index.get(hostKey)?.deleted,
    ], [hostRow.title, 3, undefined]);
    assertEquals(deletions, []);
    assert(
      warnings.some((text) =>
        text.includes("belongs to host; rejected publication from other")
      ),
    );

    failHostHydration = true;
    await routed.hydrate([hostKey, otherKey], signal);
    assertEquals(hydrated.slice(-2), [["host", hostKey], ["other", otherKey]]);
    assertEquals(turns(otherKey), 5);
    failHostHydration = false;

    const peer = structuredClone(index.get(otherKey));
    const peerWorker = secondary.bridge.start();
    failWorker(host.id);
    await waitFor(
      () => admissions.filter((id) => id === "host").length,
      (count) => count === 2,
    );
    await primary.bridge.hydrate([hostKey], signal, true);
    assertEquals(turns(hostKey), 3);
    assertEquals(index.get(otherKey), peer);
    assertEquals(secondary.bridge.start(), peerWorker);
    assertEquals(admissions.filter((id) => id === "other"), ["other"]);
    assert(warnings.includes("session digest (host)"));
    assert(!warnings.includes("session digest (other)"));
  } finally {
    releaseHost();
    releaseOther();
  }
});
