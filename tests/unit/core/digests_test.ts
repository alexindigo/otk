// SPDX-License-Identifier: LGPL-3.0-only
import { fixturePage } from "../../support/message-pages.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { Harness } from "@otk/harness";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import {
  partitionDigestScope,
  registerDigests,
} from "../../../core/features/digests.ts";
import {
  type RequestLifetime,
  RpcRegistry,
} from "../../../core/ws/registry.ts";
import { tempDir, test } from "../../support/resources.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { stub } from "./rpc_test.ts";

test("visible scopes are validated, optional, connection-owned replacements and release only their own socket", async () => {
  const db = new OtkDb(await tempDir("digest-scope-"), [], { busyms: 5000 });
  const scopes: unknown[] = [], released: string[] = [];
  const backend: Harness = {
    core: {
      kind: "external",
      version: "1",
      start: async () => {},
      stop: async () => {},
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () =>
        Promise.reject(new Error("Scope must not hydrate a session")),
      createSession: () => Promise.reject(new Error("Not used")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {
      digests: {
        scope: (owner, value) => scopes.push([owner, value]),
        release: (owner) => {
          released.push(owner);
        },
      },
    },
  };
  const rpc = new RpcRegistry(backend, db);
  registerDigests(rpc, backend);
  const one = new AbortController(), two = new AbortController();
  const first: (() => void)[] = [], second: (() => void)[] = [];
  const lifetime = (
    id: string,
    control: AbortController,
    callbacks: (() => void)[],
  ): RequestLifetime => ({
    id,
    signal: control.signal,
    defer: (release) => {
      callbacks.push(release);
    },
  });
  const a = lifetime("one", one, first), b = lifetime("two", two, second);
  try {
    const absent = new RpcRegistry({ ...backend, capabilities: {} }, db);
    registerDigests(absent, { ...backend, capabilities: {} });
    assertEquals(absent.methods(), []);
    await assertRejects(
      () => rpc.dispatch("digests.scope", { sessions: [] }),
      Error,
      "connection lifetime",
    );
    for (
      const params of [
        { directory: "   ", sessions: [] },
        { directory: "x".repeat(4097), sessions: [] },
        { directory: "/p\0bad", sessions: [] },
        { sessions: ["ses_bare"] },
        { sessions: ["tstv1-one", "tstv1-one"] },
      ]
    ) await assertRejects(() => rpc.dispatch("digests.scope", params, a));
    assertEquals(scopes, []);
    assertEquals(
      await rpc.dispatch("digests.scope", {
        directory: "/p",
        sessions: ["tstv1-one"],
      }, a),
      null,
    );
    await rpc.dispatch("digests.scope", { sessions: [] }, a);
    await rpc.dispatch("digests.scope", { directory: "/q", sessions: [] }, b);
    assertEquals(first.length, 1);
    assertEquals(second.length, 1);
    assertEquals(scopes, [
      ["one", { directory: "/p", sessions: ["tstv1-one"] }],
      ["one", { directory: undefined, sessions: [] }],
      ["two", { directory: "/q", sessions: [] }],
    ]);
    one.abort();
    first[0]();
    assertEquals(released, ["one"]);
    await assertRejects(() =>
      rpc.dispatch("digests.scope", { sessions: [] }, a)
    );
    two.abort();
    second[0]();
    assertEquals(released, ["one", "two"]);
  } finally {
    await db.close();
  }
});

test("visible digest leases partition claimed sessions and retire owners that leave the scope", async () => {
  const db = new OtkDb(await tempDir("digest-scopes-"), [
    sessionOwnersMigrations,
  ], { busyms: 0 });
  const calls: unknown[][] = [];
  const releases: (() => void)[] = [];
  const backend = (name: string) =>
    stub({
      digests: {
        scope: (id, scope) => calls.push([name, id, scope.sessions]),
        release: (id) => calls.push([name, id, "release"]),
      },
    });
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const otherRuntime = instances.add({ id: "other", kind: "stub" }, other);
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  owners.scope(instances.default.publication()).claim("tstv1-h");
  owners.scope(otherRuntime.publication()).claim("tstv1-o");
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, owners);
  registerDigests(rpc, host);
  const request = {
    id: "socket",
    signal: new AbortController().signal,
    defer: (release: () => void) => {
      releases.push(release);
    },
  };
  try {
    await rpc.dispatch("digests.scope", {
      directory: "/p",
      sessions: ["tstv1-h", "tstv1-o", "tstv1-unknown"],
    }, request);
    await rpc.dispatch("digests.scope", {
      directory: "/p",
      sessions: ["tstv1-o"],
    }, request);
    for (const release of releases) release();
    assertEquals(calls, [
      ["host", "socket", ["tstv1-h"]],
      ["other", "socket", ["tstv1-o"]],
      ["host", "socket", "release"],
      ["other", "socket", ["tstv1-o"]],
      ["other", "socket", "release"],
    ]);
  } finally {
    await db.close();
  }
});

test("digests.scope leases re-partition from source to target when ownership transfers", async () => {
  const db = new OtkDb(await tempDir("digest-transfer-"), [
    sessionOwnersMigrations,
  ], { busyms: 0 });
  const calls: unknown[][] = [];
  const releases: (() => void)[] = [];
  const backend = (name: string) =>
    stub({
      digests: {
        scope: (id, scope) => calls.push([name, id, scope.sessions]),
        release: (id) => calls.push([name, id, "release"]),
      },
    });
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const otherRuntime = instances.add({ id: "other", kind: "stub" }, other);
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  owners.scope(instances.default.publication()).claim("tstv1-a");
  owners.scope(instances.default.publication()).claim("tstv1-b");
  owners.scope(instances.default.publication()).claim("tstv1-stay");
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, owners);
  const stopDigests = registerDigests(rpc, host);
  const lifetime = (id: string): RequestLifetime => ({
    id,
    signal: new AbortController().signal,
    defer: (release: () => void) => {
      releases.push(release);
    },
  });
  try {
    // Direct unit check on partitionDigestScope.
    const initialPartition = partitionDigestScope(
      rpc.context.instanceTargets(),
      owners,
      ["tstv1-a", "tstv1-b"],
    );
    assertEquals(initialPartition.get(host.capabilities.digests!), [
      "tstv1-a",
      "tstv1-b",
    ]);
    assertEquals(initialPartition.get(other.capabilities.digests!), undefined);

    await rpc.dispatch("digests.scope", {
      directory: "/p",
      sessions: ["tstv1-a", "tstv1-b"],
    }, lifetime("sock-move"));
    await rpc.dispatch("digests.scope", {
      directory: "/p",
      sessions: ["tstv1-stay"],
    }, lifetime("sock-stay"));
    calls.length = 0;

    // Partial transfer splits sock-move across host & other; sock-stay untouched.
    owners.transfer(["tstv1-a"], "host", "other");
    assertEquals(calls, [
      ["other", "sock-move", ["tstv1-a"]],
      ["host", "sock-move", ["tstv1-b"]],
    ]);
    calls.length = 0;

    // Transferring remaining session releases host lease on sock-move cleanly.
    owners.transfer(["tstv1-b"], "host", "other");
    assertEquals(calls, [
      ["host", "sock-move", "release"],
      ["other", "sock-move", ["tstv1-a", "tstv1-b"]],
    ]);

    calls.length = 0;
    for (const release of releases) release();
    assertEquals(calls, [
      ["other", "sock-move", "release"],
      ["host", "sock-stay", "release"],
    ]);
    assertEquals(otherRuntime.descriptor.id, "other");
  } finally {
    stopDigests();
    await db.close();
  }
});
