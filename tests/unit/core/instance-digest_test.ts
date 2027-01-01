// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { type Harness, type HarnessSink, ReadAdmission } from "@otk/harness";
import { opencodeV2DigestMigrations } from "@otk/harness-opencode-v2-server";
import {
  derivedValue,
  knownDerived,
  PROTOCOL_VERSION,
  type ServerFrame,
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
// @deno-types="npm:@types/ws@8.18.1"
import WebSocket, { type RawData } from "ws";
import { startApplication } from "../../../application.ts";
import {
  bindInstanceDigests,
  InstanceDigest,
} from "../../../core/digest/runtime.ts";
import { write } from "../../../core/digest/storage.ts";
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

async function seed(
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
    await db.close();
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
  await seed(host.digestStatePath, [{ row: hostRow, calls: 3 }]);
  // A duplicate already persisted in a private cache cannot replace the owner.
  await seed(other.digestStatePath, [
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
  const workerStarts = new Map<string, { id: number; instance?: string }>();
  const readyInstances: string[] = [];
  const failWorker = digestWorkerFault({
    sent: function observeWorkerStart(command) {
      if (command.t === "start") {
        workerStarts.set(command.run, {
          id: command.id,
          instance: command.instance,
        });
      }
    },
    received: function observeWorkerReady(reply) {
      const start = workerStarts.get(reply.run);
      if (
        reply.t === "accepted" && start && reply.id === start.id &&
        start.instance
      ) readyInstances.push(start.instance);
    },
  });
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
    // Admission precedes SQLite open. A crashed owner may need another attempt;
    // the matching accepted start frame establishes the replacement's readiness.
    await waitFor(
      () => readyInstances.filter((id) => id === "host").length,
      (count) => count === 2,
    );
    assert(admissions.filter((id) => id === "host").length >= 2);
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

test("socket baseline is ready before a cold inbox row gets background I/O", async function socketBaseline() {
  const root = await tempDir("instance-digest-");
  const config = cfg();
  config.state.path = join(root, "state");
  config.server.port = 0;
  config.auth.type = "none";
  const host = {
    id: "host",
    kind: provider,
    digestStatePath: config.state.path,
  };
  const cold = entry(hostKey, "Deferred inbox row");
  const admission = new ReadAdmission();
  const firstPath = Promise.withResolvers<"retained" | "live">();
  const appSignal = new AbortController().signal;
  const liveReads: Promise<void>[] = [];
  let sink: HarnessSink;
  const backend = harness(function hydrateCold(ids, signal = appSignal) {
    if (!ids.includes(cold.id)) return Promise.resolve();
    firstPath.resolve("live");
    const read = readCold(signal);
    liveReads.push(read);
    return read;
  });
  backend.core.start = function startWithInventory(target) {
    sink = target;
    sink.bootstrapComplete();
    return Promise.resolve();
  };
  async function readCold(signal: AbortSignal) {
    const release = await admission.acquire(
      signal,
      false,
      undefined,
      "background",
    );
    try {
      signal.throwIfAborted();
      sink.indexUpsert(cold);
    } finally {
      release();
    }
  }
  function diagnostic() {}
  const digest = new InstanceDigest(host, {
    provider,
    native: {
      serviceFile: join(root, "missing.json"),
      db: join(root, "missing.db"),
      requestms: 100,
      attachments: config.attachments,
    },
    policy: config.digest,
  }, diagnostic);
  const hydrate = digest.bridge.hydrate.bind(digest.bridge);
  digest.bridge.hydrate = function witnessRetained(ids, signal, retained) {
    // Selection already leases retained turn detail with the app signal.
    // Only the inbox baseline's view-scoped acquisition is the witness.
    if (retained && signal !== appSignal && ids.includes(cold.id)) {
      firstPath.resolve("retained");
    }
    return hydrate(ids, signal, retained);
  };
  const instances = new InstanceRegistry(host, backend, digest);
  const app = await startApplication(config, instances, root, {
    signal: appSignal,
    diagnostic,
  });
  const closed = Promise.withResolvers<void>();
  let socket: WebSocket | undefined;
  let held: (() => void) | undefined;
  function releaseBackground() {
    const release = held;
    held = undefined;
    release?.();
  }
  try {
    assertEquals(instances.default.initialInventoryPending, false);
    held = await admission.acquire(appSignal, false, undefined, "background");
    const base = `http://127.0.0.1:${app.server.addr.port}`;
    const ws = socket = new WebSocket(base.replace(/^http/, "ws") + "/api/ws", {
      headers: { Origin: base },
    });
    const opened = Promise.withResolvers<void>();
    const lost = Promise.withResolvers<never>();
    const ready = Promise.withResolvers<boolean>();
    const published = Promise.withResolvers<string>();
    const epoch = 1;
    ws.once("open", opened.resolve);
    ws.on("error", lost.reject);
    ws.once("close", function finishSocket(code, reason) {
      closed.resolve();
      lost.reject(new Error(`Socket closed (${code}): ${reason.toString()}`));
    });
    ws.on("message", function receiveFrame(data: RawData) {
      const frame: ServerFrame = JSON.parse(data.toString());
      if (frame.epoch !== epoch) return;
      if (frame.t === "view.ready") ready.resolve(held !== undefined);
      if (frame.t === "index.snapshot" || frame.t === "index.patch") {
        ws.send(JSON.stringify({ t: "index.applied", epoch, rev: frame.rev }));
      }
      if (frame.t === "index.patch") {
        for (const op of frame.ops) {
          if (op.op === "upsert" && op.entry.id === cold.id) {
            published.resolve(op.entry.title);
          }
        }
      }
    });
    await Promise.race([opened.promise, lost.promise]);
    ws.send(JSON.stringify({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch, selected: cold.id, crumbs: [], rows: [] },
    }));
    assertEquals(
      await Promise.race([firstPath.promise, lost.promise]),
      "retained",
      "Socket baseline entered live hydration while background I/O was held",
    );
    assert(
      await Promise.race([ready.promise, lost.promise]),
      "view.ready must arrive before the background permit is released",
    );
    assertEquals(app.index.getMetadata(cold.id), undefined);
    releaseBackground();
    assertEquals(
      await Promise.race([published.promise, lost.promise]),
      cold.title,
    );
  } finally {
    releaseBackground();
    try {
      await Promise.allSettled(liveReads);
      if (socket) {
        socket.terminate();
        await closed.promise;
      }
    } finally {
      await app.stop();
    }
  }
});

test("turn-residency recovers across disjoint hydration, transferOwner, late add/evict, late admission and worker crash", async () => {
  const root = await tempDir("instance-digest-residency-");
  const host = {
    id: "host",
    kind: provider,
    digestStatePath: join(root, "state-host"),
  };
  const other = {
    id: "other",
    kind: provider,
    digestStatePath: join(root, "state-other"),
  };
  const late = {
    id: "late",
    kind: provider,
    digestStatePath: join(root, "state-late"),
  };
  const lateKey = `${hostKey}_late`;
  const admittedKey = `${hostKey}_admitted`;
  const hostRow = entry(hostKey, "Host session");
  const otherHostRow = entry(hostKey, "Transferred host session");
  const lateRow = entry(lateKey, "Late instance session");
  const admittedRow = entry(admittedKey, "Late admitted session");

  await seed(host.digestStatePath, [{ row: hostRow, calls: 3 }]);
  await seed(other.digestStatePath, [
    { row: otherHostRow, calls: 9 },
    { row: admittedRow, calls: 6 },
  ]);
  await seed(late.digestStatePath, [{ row: lateRow, calls: 4 }]);

  const db = new OtkDb(host.digestStatePath, [sessionOwnersMigrations], {
    busyms: 50,
  });
  resources().defer("residency ownership DB", () => db.close());
  const diagnostic = () => {};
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
      },
      diagnostic,
    );

  const workerStarts = new Map<string, { id: number; instance?: string }>();
  const readyInstances: string[] = [];
  const failWorker = digestWorkerFault({
    sent(command) {
      if (command.t === "start") {
        workerStarts.set(command.run, {
          id: command.id,
          instance: command.instance,
        });
      }
    },
    received(reply) {
      const start = workerStarts.get(reply.run);
      if (
        reply.t === "accepted" && start && reply.id === start.id &&
        start.instance
      ) readyInstances.push(start.instance);
    },
  });

  const primary = build(host);
  const secondary = build(other);
  const hydrateOptions: {
    ids: readonly string[];
    retained?: boolean;
    options?: { turns?: boolean };
  }[] = [];
  const origHydrate = primary.bridge.hydrate.bind(primary.bridge);
  primary.bridge.hydrate = (ids, signal, retained, options) => {
    hydrateOptions.push({ ids: [...ids], retained, options });
    return origHydrate(ids, signal, retained, options);
  };

  const noopHarness = () => harness(() => Promise.resolve());
  const registry = new InstanceRegistry(host, noopHarness(), primary);
  resources().defer("residency host", () => registry.default.stop());
  const secondaryRuntime = registry.add(other, noopHarness(), secondary);
  resources().defer("residency other", () => secondaryRuntime.stop());

  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), diagnostic);
  index.bindProjectOwners(owners, host.id);
  const routed = bindInstanceDigests(registry, index, owners, diagnostic);
  resources().defer("residency routed", () => routed.close());

  const signal = new AbortController().signal;
  assert(owners.scope(registry.default.publication()).claim(hostKey));
  const turnsOf = (id: string) =>
    derivedValue(index.get(id)?.digest.turns[turn])?.calls;

  // Boundary 1 + disjoint hydration: concurrent inbox metadata hydration passes
  // { turns: false } and cannot swallow retainTurns' loadTurns snapshot.
  const releaseHost = index.retainTurns(hostKey);
  try {
    await routed.hydrate([hostKey], signal);
    assert(
      hydrateOptions.some((call) =>
        call.ids.includes(hostKey) && call.options?.turns === false
      ),
      "Inbox metadata hydration must pass { turns: false }",
    );
    await waitFor(
      () => [turnsOf(hostKey), index.turnResidency(hostKey)],
      ([calls, state]) => calls === 3 && state === "resident",
    );

    // Boundary 5: worker crash/restart automatically reloads active turn leases
    // via observeRecovery without any manual hydrate call.
    const startsBeforeCrash = readyInstances.filter((id) =>
      id === host.id
    ).length;
    failWorker(host.id);
    await waitFor(
      () => readyInstances.filter((id) => id === host.id).length,
      (count) => count > startsBeforeCrash,
    );
    await waitFor(
      () => [turnsOf(hostKey), index.turnResidency(hostKey)],
      ([calls, state]) => calls === 3 && state === "resident",
    );

    // Boundary 2: ownership transfer evicts stale turns and reloads from new owner.
    owners.transfer([hostKey], host.id, other.id);
    await waitFor(
      () => [turnsOf(hostKey), index.turnResidency(hostKey)],
      ([calls, state]) => calls === 9 && state === "resident",
    );
  } finally {
    releaseHost();
  }

  // Boundary 4: multi-instance lease acquired BEFORE ownership admission reloads
  // automatically once ownership.observeAdmission fires.
  const releaseAdmitted = index.retainTurns(admittedKey);
  try {
    assertEquals(index.turnResidency(admittedKey), "loading");
    assertEquals(turnsOf(admittedKey), undefined);
    assert(owners.scope(secondaryRuntime.publication()).claim(admittedKey));
    await waitFor(
      () => [turnsOf(admittedKey), index.turnResidency(admittedKey)],
      ([calls, state]) => calls === 6 && state === "resident",
    );
  } finally {
    releaseAdmitted();
  }

  // Boundary 3: lease acquired before late instance attaches, then evict -> re-add -> reload.
  const releaseLate = index.retainTurns(lateKey);
  try {
    const lateDigest1 = build(late);
    const lateRuntime1 = registry.add(late, noopHarness(), lateDigest1);
    assert(owners.scope(lateRuntime1.publication()).claim(lateKey));
    await waitFor(
      () => [turnsOf(lateKey), index.turnResidency(lateKey)],
      ([calls, state]) => calls === 4 && state === "resident",
    );

    // Evict the instance (dropping index entry and invalidating residency), then re-add.
    index.evictInstance((id) => id === lateKey, late.id);
    assertEquals(index.get(lateKey), undefined);
    assertEquals(index.turnResidency(lateKey), "loading");
    assert(index.incompleteTurnLeases().includes(lateKey));
    registry.remove(late.id);
    await lateRuntime1.stop();

    const lateDigest2 = build(late);
    const lateRuntime2 = registry.add(late, noopHarness(), lateDigest2);
    resources().defer("residency late2", () => lateRuntime2.stop());
    await waitFor(
      () => [turnsOf(lateKey), index.turnResidency(lateKey)],
      ([calls, state]) => calls === 4 && state === "resident",
    );
  } finally {
    releaseLate();
  }
});

test("digest runtime passes interactive priority for selected-view cache misses and default background priority for bulk replay", async () => {
  const root = await tempDir("digest-priority-");
  const db = new OtkDb(join(root, "state"), [sessionOwnersMigrations], {
    busyms: 50,
  });
  resources().defer("priority db", () => db.close());

  const hydrateCalls: {
    ids: readonly string[];
    priority?: "interactive" | "background";
  }[] = [];
  const selectedKey = "tstv1-selected-miss";
  const backgroundKey = "tstv1-bg-miss";
  const nonViewKey = "tstv1-non-view";

  const hostDesc = {
    id: "host",
    kind: provider,
    digestStatePath: join(root, "state"),
  };
  const h = harness((ids, _signal, options) => {
    hydrateCalls.push({ ids: [...ids], priority: options?.priority });
    return Promise.resolve();
  });
  const fakeDigest = {
    descriptor: hostDesc,
    bindIndex() {},
    bridge: {
      publishrows: 64,
      hydrate: () => Promise.resolve(),
      loadTurns: () => Promise.resolve(),
      observeRecovery: () => () => {},
      projectEvidence: () => undefined,
      stop: () => Promise.resolve(),
    },
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  } as unknown as InstanceDigest;

  const registry = new InstanceRegistry(hostDesc, h, fakeDigest);
  await registry.default.start({
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    bootstrapComplete() {},
    content() {},
    invalidate() {},
  });
  registry.default.connectionState = "connected";
  registry.default.inventoryComplete();
  resources().defer("priority default", () => registry.default.stop());
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(owners, hostDesc.id);
  const scope = owners.scope(registry.default.publication());
  scope.claim(selectedKey);
  scope.claim(backgroundKey);
  scope.claim(nonViewKey);

  const routed = bindInstanceDigests(registry, index, owners, () => {});
  resources().defer("priority routed", () => routed.close());
  const { signal } = new AbortController();

  // 1. Selected-view cache miss calls core.hydrate([selected], signal, { priority: "interactive" }),
  // while the deferred replay() for remaining missing keys uses default ("background") priority.
  await routed.hydrate([selectedKey, backgroundKey], signal, {
    mode: "view",
    selected: selectedKey,
  });
  await waitFor(
    () =>
      hydrateCalls.some((c) =>
        c.ids.includes(backgroundKey) && c.priority === undefined
      ),
    Boolean,
  );
  const selectedCall = hydrateCalls.find((c) =>
    c.ids.length === 1 && c.ids[0] === selectedKey
  );
  assert(selectedCall, "expected interactive hydrate for selected cache miss");
  assertEquals(selectedCall.priority, "interactive");
  const replayCall = hydrateCalls.find((c) => c.ids.includes(backgroundKey));
  assert(
    replayCall,
    "expected background replay hydrate for non-selected miss",
  );
  assertEquals(replayCall.priority, undefined);

  // 2. Non-view bulk hydrate uses default ("background") priority.
  hydrateCalls.length = 0;
  await routed.hydrate([nonViewKey], signal);
  assertEquals(hydrateCalls, [{ ids: [nonViewKey], priority: undefined }]);
});
