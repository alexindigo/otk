// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { Harness } from "@otk/harness";
import type { StorageUsage } from "@otk/protocol";
import { OtkDb } from "@otk/store";
import {
  measureInstanceStorage,
  registerStorageUsage,
} from "../../../core/features/storage-usage.ts";
import { InstanceRegistry, LocalAuth, RpcRegistry } from "../../../core/mod.ts";
import { startApplication } from "../../../application.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { cfg, fixture } from "./support.ts";
import { requestLane } from "../../../core/requests/admission.ts";

function backend(): Harness {
  return {
    capabilities: {},
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      getSession: () => Promise.reject(new Error("unused")),
      createSession: () => Promise.reject(new Error("unused")),
      identities: () => Promise.resolve([]),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
  };
}

test("instance storage stats digest and all reader database files without opening SQLite or exposing paths", async () => {
  const root = await fixture();
  await Deno.mkdir(join(root, "readers", "one"), { recursive: true });
  await Deno.mkdir(join(root, "readers", "two"), { recursive: true });
  await Deno.writeFile(join(root, "digest.db"), new Uint8Array(11));
  await Deno.writeFile(join(root, "digest.db-wal"), new Uint8Array(3));
  await Deno.writeFile(
    join(root, "readers", "one", "digest.db"),
    new Uint8Array(5),
  );
  await Deno.writeFile(
    join(root, "readers", "one", "digest.db-wal"),
    new Uint8Array(7),
  );
  await Deno.writeFile(
    join(root, "readers", "two", "otk.db"),
    new Uint8Array(13),
  );
  await Deno.writeFile(
    join(root, "readers", "two", "otk.db-wal"),
    new Uint8Array(17),
  );
  await Deno.writeTextFile(join(root, "readers", "ignored"), "not a directory");
  const measured = await measureInstanceStorage("one", root);
  assertEquals(measured, {
    instanceID: "one",
    digest: { state: "available", databaseBytes: 11, walBytes: 3 },
    reader: { state: "available", databaseBytes: 18, walBytes: 24 },
  });
  assert(!JSON.stringify(measured).includes(root));
  assertEquals(await measureInstanceStorage("missing", join(root, "absent")), {
    instanceID: "missing",
    digest: { state: "unavailable" },
  });
  await Deno.mkdir(join(root, "readers", "one", "otk.db"));
  assertEquals((await measureInstanceStorage("one", root)).reader, {
    state: "unavailable",
  });
  await Deno.remove(join(root, "digest.db-wal"));
  assertEquals((await measureInstanceStorage("one", root)).digest, {
    state: "available",
    databaseBytes: 11,
    walBytes: 0,
  });
});

test("storage registration is a volatile interactive read with an injected sampling clock", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 0 });
  const harness = backend();
  const rpc = new RpcRegistry(harness, db);
  try {
    registerStorageUsage(rpc, {
      store: db,
      instances: InstanceRegistry.standalone(harness),
      now: () => 123,
    });
    const policy = rpc.policy("storage.usage")!;
    assertEquals(policy.kind, "read");
    assertEquals(
      requestLane(policy, { method: "storage.usage" }),
      "foreground",
    );
    assertEquals(policy.receipt(undefined), undefined);
    const result = await rpc.dispatch("storage.usage", {}) as StorageUsage;
    assertEquals(result.sampledAt, 123);
    assertEquals(result.userData.state, "available");
    assertEquals(result.instances, [{
      instanceID: "standalone",
      digest: { state: "unsupported" },
    }]);
    await db.close();
    assertEquals(
      (await rpc.dispatch("storage.usage", {}) as StorageUsage).userData,
      { state: "unavailable" },
    );
  } finally {
    await db.close();
  }
});

test("instance stat and directory failures become path-free unavailable states", async () => {
  const root = await fixture();
  const stat = Deno.stat, readDir = Deno.readDir;
  Deno.stat = () => Promise.reject(new Deno.errors.PermissionDenied(root));
  Deno.readDir = async function* deniedDirectory() {
    yield* [];
    throw new Deno.errors.PermissionDenied(root);
  };
  try {
    assertEquals(await measureInstanceStorage("one", root), {
      instanceID: "one",
      digest: { state: "unavailable" },
      reader: { state: "unavailable" },
    });
  } finally {
    Deno.stat = stat;
    Deno.readDir = readDir;
  }
});

test("storage usage is delivered only over authenticated websocket RPC, never bootstrap health or session", async () => {
  const settings = cfg(), root = await fixture();
  settings.state.path = root;
  settings.server.port = 0;
  Object.assign(settings.auth, {
    type: "password",
    username: "tester",
    password: "fixture-password",
    cookiename: "storage_fixture",
    secretkey: "01234567890123456789012345678901",
  });
  const app = await startApplication(
    settings,
    InstanceRegistry.standalone(backend()),
    root,
  );
  try {
    const url = `http://127.0.0.1:${app.server.addr.port}`;
    const unauthorized = await fetch(`${url}/api/ws`, {
      headers: { Origin: url },
    });
    assertEquals(unauthorized.status, 401);
    await unauthorized.text();
    for (const path of ["health", "session"]) {
      const response = await fetch(`${url}/api/${path}`, {
        headers: { Origin: url },
      });
      const body = await response.text();
      assert(!body.includes("databaseBytes"));
      assert(!body.includes("walBytes"));
      assert(!body.includes(root));
    }
    const auth = new LocalAuth(settings.auth);
    const cookie = `${settings.auth.cookiename}=${await auth.login(
      "tester",
      "fixture-password",
    )}`;
    const client = new WsClient(url, cookie);
    try {
      await client.connect();
      const result = await client.rpc<StorageUsage>("storage.usage", {});
      assertEquals(result.userData.state, "available");
      assert(result.sampledAt > 0);
      assert(!JSON.stringify(result).includes(root));
    } finally {
      await client.close();
    }
  } finally {
    await app.stop();
  }
});
