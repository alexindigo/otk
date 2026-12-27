// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { type Harness, type HarnessSink } from "@otk/harness";
import type { ServerFrame, SessionMetadata } from "@otk/protocol";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  bindInstanceDigests,
  InstanceDigest,
} from "../../../core/digest/runtime.ts";
import { PermissionFeature } from "../../../core/features/approvals.ts";
import { FormsFeature } from "../../../core/features/forms.ts";
import { RequestHandles } from "../../../core/features/request-handles.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { noHarness } from "../../../harness-selection.ts";
import { cfg } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

const descriptor = { id: "host", kind: "fixture" };

Deno.test("the registry removes secondaries and publishes default replacement in order", () => {
  const registry = new InstanceRegistry(descriptor, noHarness);
  const old = registry.default;
  const secondary = registry.add({ ...descriptor, id: "secondary" }, noHarness);
  const events: string[] = [];
  registry.onRemove((owner) => {
    assertEquals(registry.get(owner.descriptor.id), undefined);
    events.push(`remove:${owner.descriptor.id}`);
  });
  registry.onAdd((owner) => {
    assertStrictEquals(registry.get(owner.descriptor.id), owner);
    assertStrictEquals(registry.default, owner);
    events.push(`add:${owner.descriptor.id}`);
  });
  assertThrows(() => registry.remove("host"));
  assertThrows(() => registry.replaceDefault(secondary.descriptor, noHarness));
  assertStrictEquals(registry.default, old);
  assertStrictEquals(registry.remove("secondary"), secondary);
  assertEquals(registry.remove("secondary"), undefined);
  const { previous, next } = registry.replaceDefault(descriptor, noHarness);
  assertStrictEquals(previous, old);
  assertStrictEquals(next, registry.default);
  assertEquals(old.publication().active(), false);
  assertEquals(
    next.publication().generation > old.publication().generation,
    true,
  );
  assertEquals(events, ["remove:secondary", "remove:host", "add:host"]);
});

function session(id: string): SessionMetadata {
  return {
    id,
    title: id,
    projectID: "project",
    directory: "/shared",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 1,
      childPermissions: 0,
      questions: 0,
      childQuestions: 0,
    },
  };
}

test("digest routing drops a detached bridge before installing its replacement", async () => {
  const path = await fixture();
  const db = new OtkDb(path, [sessionOwnersMigrations], { busyms: 5000 });
  await using _close = { [Symbol.asyncDispose]: () => db.close() };
  const host = { ...descriptor, digestStatePath: path };
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const registry = new InstanceRegistry(host, noHarness);
  const index = new IndexStore();
  const diagnostic = () => {};
  const routed = bindInstanceDigests(registry, index, ownership, diagnostic);
  try {
    const digest = new InstanceDigest(host, {
      provider: "fixture",
      policy: cfg().digest,
    }, diagnostic);
    registry.replaceDefault(host, noHarness, digest);
    assertStrictEquals(routed.bridges.get(host.id), digest.bridge);
    registry.replaceDefault(host, noHarness);
    assertEquals(routed.bridges.has(host.id), false);
  } finally {
    routed.close();
  }
});

test("eviction retires only live rows and keeps saved approval policies and ownership", async () => {
  const db = new OtkDb(await fixture(), [
    permissionMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  await using _close = { [Symbol.asyncDispose]: () => db.close() };
  const index = new IndexStore();
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const registry = new InstanceRegistry(descriptor, noHarness);
  const secondary = registry.add({ ...descriptor, id: "secondary" }, noHarness);
  const permissions = new PermissionStore(db);
  const approvals = new PermissionFeature(
    permissions,
    index,
    undefined,
    registry,
  );
  try {
    index.bindProjectOwners(ownership, "host");
    index.scoped(ownership.scope(registry.default.publication()))
      .upsertMetadata(session("keep"));
    index.scoped(ownership.scope(secondary.publication()))
      .upsertMetadata(session("hide"));
    permissions.setAuto("hide", true);
    assertEquals(index.catalog("/shared").length, 2);
    const permanent: string[] = [];
    const frames: ServerFrame[] = [];
    index.observeRemoval((id) => permanent.push(id));
    index.flush();
    index.listen((frame) => frames.push(frame));
    const revision = index.rev;

    secondary.retirePublications();
    assertEquals(
      index.evictInstance(
        (id) => ownership.get(id) === "secondary",
        "secondary",
      ),
      1,
    );
    registry.remove("secondary");
    assertEquals(index.snapshotEntries().map(({ id }) => id), ["keep"]);
    assertEquals(index.catalog("/shared").map(({ id }) => id), ["keep"]);
    assertEquals([...approvals.pendingSessions()], ["keep"]);
    assertEquals(permanent, []);
    assertEquals(permissions.policies().session.get("hide"), true);
    assertEquals(ownership.get("hide"), "secondary");
    assertEquals(index.rev, revision + 1);
    assertEquals(frames, [{
      t: "index.patch",
      rev: revision + 1,
      ops: [{ op: "evict", id: "hide" }],
    }]);
    const replacement = registry.add(secondary.descriptor, noHarness);
    index.scoped(ownership.scope(replacement.publication()))
      .upsertMetadata(session("hide"));
    assertEquals(index.catalog("/shared").map(({ id }) => id), [
      "keep",
      "hide",
    ]);
  } finally {
    approvals.close();
  }
});

test("removing an instance stops its form watcher and clears its pending partition", async () => {
  let unwatched = 0;
  const harness: Harness = {
    ...noHarness,
    core: {
      ...noHarness.core,
      start: (sink: HarnessSink) => {
        sink.connection("connected");
        return Promise.resolve();
      },
    },
    capabilities: {
      forms: {
        list: () =>
          Promise.resolve([{
            id: "form",
            title: "Pending",
            owner: { kind: "location", directory: "/shared" },
            directory: "/shared",
            fields: [],
          }]),
        watch: () => () => unwatched++,
        reply: () => Promise.resolve(),
        cancel: () => Promise.resolve(),
      },
    },
  };
  const registry = new InstanceRegistry(descriptor, noHarness, undefined, true);
  const owner = registry.add({ ...descriptor, id: "secondary" }, harness);
  const feature = new FormsFeature(undefined, (error) => {
    throw error;
  }, new RequestHandles(registry));
  try {
    feature.instanceConnection("secondary", "connected");
    await feature.snapshot();
    assertEquals(feature.locations(), { "/shared": 1 });
    const frames: ServerFrame[] = [];
    feature.listen((frame) => frames.push(frame));
    owner.retirePublications();
    registry.remove("secondary");
    assertEquals(unwatched, 1);
    assertEquals(feature.locations(), {});
    assertEquals(frames.map((frame) => frame.t), ["forms.pending"]);
  } finally {
    feature.close();
  }
});
