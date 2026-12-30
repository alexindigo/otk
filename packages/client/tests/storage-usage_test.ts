// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { StorageUsage } from "@otk/protocol";
import {
  createStorageUsage,
  formatStorageUsageSummary,
  isStorageUsageUnsupported,
  type StorageUsageConnection,
  storageUsagePresentation,
} from "../storage-usage.ts";
import { RequestFailure } from "../failures.ts";
import { formatBytes, metaList } from "../format.ts";
import { createIndex } from "../index.ts";
import { createServerResources } from "../server-resources.ts";
import { SidecarConnection } from "../connection.ts";
import { createState, type StateFactory } from "../state.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";

const usage: StorageUsage = {
  sampledAt: 10,
  userData: {
    state: "available",
    databaseBytes: 1024,
    walBytes: 1024,
    reusableBytes: 1024,
  },
  instances: [{
    instanceID: "one",
    digest: { state: "available", databaseBytes: 1024, walBytes: 0 },
    reader: { state: "available", databaseBytes: 1024, walBytes: 1024 },
  }],
};

Deno.test("Settings storage presentation hides omitted, idle and unsupported owners and distinguishes pending, ready, refresh and retry", () => {
  assertEquals(storageUsagePresentation(undefined), undefined);
  assertEquals(storageUsagePresentation({ tag: "idle" }), undefined);
  assertEquals(storageUsagePresentation({ tag: "unsupported" }), undefined);
  assertEquals(storageUsagePresentation({ tag: "loading" }), {
    text: "Checking...",
    busy: true,
  });
  assertEquals(storageUsagePresentation({ tag: "ready", usage }), {
    text: formatStorageUsageSummary(usage),
    action: "Refresh",
    busy: false,
  });
  assertEquals(storageUsagePresentation({ tag: "loading", usage }), {
    text: formatStorageUsageSummary(usage),
    action: "Refresh",
    busy: true,
  });
  assertEquals(storageUsagePresentation({ tag: "failed", usage }), {
    text: "Unavailable",
    action: "Retry",
    busy: false,
  });
});

function fixture() {
  const reads: {
    deferred: ReturnType<typeof Promise.withResolvers<StorageUsage>>;
    signal: AbortSignal;
  }[] = [];
  const listeners = new Set<() => void>();
  const connection: StorageUsageConnection = {
    generation: 1,
    connected: true,
    read(signal) {
      const deferred = Promise.withResolvers<StorageUsage>();
      reads.push({ deferred, signal });
      return deferred.promise;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const owner = createStorageUsage(connection, () => 99);
  return {
    owner,
    reads,
    listeners,
    change(generation: number, connected = true) {
      Object.assign(connection, { generation, connected });
      for (const listener of listeners) listener();
    },
  };
}

Deno.test("storage read is demand-driven, coalesces loads and keeps last-good data while refreshing", async () => {
  const f = fixture();
  assertEquals(f.owner.state, { tag: "idle" });
  assertEquals(f.reads.length, 0);
  const loading = f.owner.load();
  assertEquals(f.owner.state.tag, "loading");
  assertEquals(f.owner.load(), loading);
  await Promise.resolve();
  assertEquals(f.reads.length, 1);
  f.reads[0].deferred.resolve(usage);
  await loading;
  assertEquals(f.owner.state, { tag: "ready", usage });
  assertEquals(f.owner.checkedAt, 99);
  await f.owner.load();
  assertEquals(f.reads.length, 1);
  const refresh = f.owner.refresh();
  assertEquals(f.owner.state, { tag: "loading", usage });
  await Promise.resolve();
  const next = { ...usage, sampledAt: 20 };
  f.reads[1].deferred.resolve(next);
  await refresh;
  assertEquals(f.owner.state, { tag: "ready", usage: next });
  f.owner.stop();
  assertEquals(f.listeners.size, 0);
});

Deno.test("storage read state remains invocation-current with deferred framework publication", async () => {
  const changes: (() => void)[] = [];
  const deferredFactory: StateFactory = (initial) => {
    const state = createState(initial);
    return {
      ...state,
      update(change) {
        changes.push(() => state.update(change));
      },
    };
  };
  const connection: StorageUsageConnection = {
    generation: 1,
    connected: true,
    read: () => Promise.resolve(usage),
    subscribe: () => () => {},
  };
  const owner = createStorageUsage(connection, () => 99, deferredFactory);
  try {
    const work = owner.load();
    assertEquals(owner.state.tag, "loading");
    await work;
    assertEquals(owner.state.tag, "ready");
    assertEquals(owner.state.usage, usage);
    const refresh = owner.refresh();
    assertEquals(owner.state, { tag: "loading", usage });
    await refresh;
    for (const change of changes) change();
    assertEquals(owner.state, { tag: "ready", usage });
  } finally {
    owner.stop();
  }
});

Deno.test("storage unknown-method compatibility is quiet and ordinary failures remain retryable without leaking errors", async () => {
  for (
    const cause of [
      new Error("Unknown method: storage.usage"),
      new Error("Method not found"),
      new RequestFailure({
        code: "method",
        retry: "none",
        diagnosticID: "fixture",
      }),
    ]
  ) {
    assert(isStorageUsageUnsupported(cause));
    const f = fixture();
    const loading = f.owner.load();
    await Promise.resolve();
    f.reads[0].deferred.reject(cause);
    await loading;
    assertEquals(f.owner.state, { tag: "unsupported" });
    await f.owner.load();
    assertEquals(f.reads.length, 1);
    f.owner.stop();
  }
  assert(!isStorageUsageUnsupported(new Error("not permitted")));
  const f = fixture();
  const loading = f.owner.load();
  await Promise.resolve();
  f.reads[0].deferred.reject(new Error("private /root/secret/file"));
  await loading;
  assertEquals(f.owner.state, {
    tag: "failed",
    usage: undefined,
    error: "Storage usage unavailable",
  });
  const retry = f.owner.refresh();
  assertEquals(f.owner.state.tag, "loading");
  await Promise.resolve();
  f.reads[1].deferred.resolve(usage);
  await retry;
  assertEquals(f.owner.state, { tag: "ready", usage });
  const refresh = f.owner.refresh();
  await Promise.resolve();
  f.reads[2].deferred.reject(new Error("unavailable"));
  await refresh;
  assertEquals(f.owner.state.usage, usage);
  assertEquals(f.owner.state.tag, "failed");
  f.owner.stop();
});

Deno.test("storage reads fence transport generations, disconnects, and stopped owners", async () => {
  const f = fixture();
  const first = f.owner.load();
  await Promise.resolve();
  f.change(2);
  assert(f.reads[0].signal.aborted);
  assertEquals(f.owner.state.tag, "idle");
  const second = f.owner.load();
  await Promise.resolve();
  f.reads[0].deferred.resolve(usage);
  await first;
  assertEquals(f.owner.state.tag, "loading");
  f.reads[1].deferred.resolve({ ...usage, sampledAt: 20 });
  await second;
  assertEquals(f.owner.state.usage?.sampledAt, 20);
  f.change(2, false);
  await f.owner.load();
  assertEquals(f.owner.state.tag, "failed");
  f.change(3);
  const third = f.owner.load();
  await Promise.resolve();
  f.owner.stop();
  assert(f.reads[2].signal.aborted);
  f.reads[2].deferred.resolve(usage);
  await third;
  assertEquals(f.owner.state.tag, "loading");
  await f.owner.refresh();
  assertEquals(f.reads.length, 3);
});

Deno.test("storage summary totals WAL plus databases, excludes reusable space, and omits unavailable indexes", () => {
  assertEquals(
    formatStorageUsageSummary(usage),
    metaList([
      `${formatBytes(2048)} OTK`,
      `${formatBytes(3072)} index`,
    ]),
  );
  assertEquals(
    formatStorageUsageSummary({
      ...usage,
      instances: [{
        instanceID: "missing",
        digest: { state: "unavailable" },
      }],
    }),
    `${formatBytes(2048)} OTK`,
  );
  assertEquals(
    formatStorageUsageSummary({
      sampledAt: 1,
      userData: { state: "unavailable" },
      instances: [],
    }),
    "OTK unavailable",
  );
  assertEquals(
    formatStorageUsageSummary({
      ...usage,
      instances: [{
        instanceID: "empty",
        digest: { state: "available", databaseBytes: 0, walBytes: 0 },
      }],
    }),
    metaList([`${formatBytes(2048)} OTK`, `${formatBytes(0)} index`]),
  );
});

Deno.test("server resources share storage owners per sidecar and dispose outstanding reads on removal and stop", async () => {
  const store = createState<{ list: SidecarState[] }>({
    list: ["local", "remote"].map((id) => ({
      id,
      label: id,
      baseUrl: "",
      status: "connected",
      harness: "connected",
      capabilities: [],
      connectionVersion: 1,
    })),
  });
  const reads: {
    id: string;
    signal: AbortSignal;
    result: ReturnType<typeof Promise.withResolvers<StorageUsage>>;
  }[] = [];
  const connections = new Map(store.state.list.map(({ id }) => {
    const connection = new SidecarConnection("http://127.0.0.1:1502", {
      status() {},
      frame() {},
    });
    Object.defineProperty(connection, "connected", { value: true });
    connection.rpc.call = (method, _params, options) => {
      assertEquals(method, "storage.usage");
      assert(options && !(options instanceof AbortSignal));
      assertEquals(options.presentation, "feature-owned");
      assert(options.signal);
      const result = Promise.withResolvers<StorageUsage>();
      reads.push({ id, signal: options.signal, result });
      return result.promise as never;
    };
    return [id, connection] as const;
  }));
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
    connection: (id) => connections.get(id)!,
    start() {},
    stop() {
      for (const connection of connections.values()) connection.stop();
    },
    add: () => Promise.resolve("unused"),
    remove(id) {
      store.update((draft) => {
        draft.list = draft.list.filter((item) => item.id !== id);
      });
    },
  };
  const resources = createServerResources({
    index: createIndex(),
    sidecars: () => sidecars,
    localCacheOptions: () => ({ principalStore: null }),
  });
  try {
    const local = resources.storageUsage("local");
    const remote = resources.storageUsage("remote");
    assertEquals(resources.storageUsage("local"), local);
    assert(local !== remote);
    assertEquals(reads.length, 0);
    const localRead = local.load(), remoteRead = remote.load();
    await Promise.resolve();
    assertEquals(reads.map((read) => read.id), ["local", "remote"]);
    resources.remove("remote");
    assert(reads[1].signal.aborted);
    resources.stop();
    assert(reads[0].signal.aborted);
    for (const read of reads) read.result.resolve(usage);
    await Promise.all([localRead, remoteRead]);
    await local.refresh();
    await remote.refresh();
    assertEquals(reads.length, 2);
  } finally {
    resources.stop();
  }
});
