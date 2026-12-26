// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { HarnessSink } from "@otk/harness";
import {
  type HistoryEntry,
  OperationFailure,
  type ProjectEditSnapshot,
  requestFingerprint,
} from "@otk/protocol";
import {
  OtkDb,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { registerProjectEdit } from "../../../core/features/project-edit.ts";
import { registerProviders } from "../../../core/features/providers.ts";
import { register as registerHistory } from "../../../core/features/history.ts";
import { register as registerSessions } from "../../../core/features/sessions.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { PlacementResolver } from "../../../core/placement.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

test("placement only chooses a registered desired instance", () => {
  const scope = { directory: "/same-path", projectID: "canonical" };
  let ready = false;
  const resolver = new PlacementResolver("host", (input) => {
    assertEquals(input, scope);
    return "project";
  }, (id) => ready && id === "project");
  assertEquals(resolver.resolve(scope), "host");
  ready = true;
  assertEquals(resolver.resolve(scope), "project");
  assertEquals(new PlacementResolver().resolve({ directory: "/p" }), "host");
  assertEquals(
    new PlacementResolver("other").resolve({ directory: "/p" }),
    "other",
  );
});

test("roots follow placement, children keep their admitted parent's instance", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const calls: string[] = [];
  const backend = (owner: string) => {
    const harness = stub();
    harness.core.createSession = (input) => {
      calls.push(owner);
      return Promise.resolve({
        id: `tstv1-${owner}-new`,
        directory: input.directory,
        parentID: input.parentID,
        projectID: "native-project",
        title: "New",
        archived: false,
        time: { created: 1, updated: 1 },
      });
    };
    return harness;
  };
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  instances.add({ id: "other", kind: "stub" }, other);
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  const parentID = "tstv1-host-parent";
  assert(owners.scope(instances.default.publication()).claim(parentID));
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, owners, { resolve: () => "other" });
  registerSessions(rpc, host);
  try {
    await rpc.dispatch("session.create", { directory: "/p" });
    await rpc.dispatch("session.create", { directory: "/p", parentID });
    assertEquals(calls, ["other", "host"]);
    assertEquals(owners.get("tstv1-other-new"), "other");
    assertEquals(owners.get("tstv1-host-new"), "host");
  } finally {
    await db.close();
  }
});

test("native project edit recovers after reopen on its receipt instance, not new placement", async () => {
  const path = await fixture();
  const migrations = [requestsMigrations, sessionOwnersMigrations];
  const calls: string[] = [];
  let assignment = "other";
  const backend = (owner: string) => {
    const snapshot: ProjectEditSnapshot = {
      projectID: "equal-native-id",
      directory: "/p",
      fields: ["name"],
      values: { name: "Before", icon: "", color: "", startScript: "" },
      colors: [],
      hints: [],
    };
    return stub({
      projectEdit: {
        read() {
          calls.push(`${owner}:read`);
          return Promise.resolve(structuredClone(snapshot));
        },
        prepare(_target, patch) {
          return Promise.resolve(() => {
            calls.push(`${owner}:effect`);
            Object.assign(snapshot.values, patch);
            return Promise.reject(
              new OperationFailure(
                "unknown",
                "native.unknown",
                new Error("Lost reply"),
              ),
            );
          });
        },
      },
    });
  };
  const host = backend("host"), other = backend("other");
  function open() {
    const db = new OtkDb(path, migrations, { busyms: 0 });
    const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
    const owner = instances.add({ id: "other", kind: "stub" }, other);
    const rpc = new RpcRegistry(host, db);
    rpc.bindSessions(
      instances,
      new OwnershipMap(new SessionOwners(db), () => {}),
      {
        resolve() {
          calls.push(`placement:${assignment}`);
          return assignment;
        },
      },
    );
    registerProjectEdit(rpc, host);
    const receipts = new Requests(db);
    const requests = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    return { db, receipts, requests, owner };
  }
  const first = open();
  await first.requests.start();
  const ref = {
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    id: crypto.randomUUID(),
    window: first.requests.window().id,
  };
  const key = {
    principal: "local",
    client_id: ref.clientID,
    intent_key: ref.key,
  };
  try {
    await first.owner.start({} as HarnessSink);
    first.owner.connectionState = "connected";
    await first.requests.accept("local", {
      t: "request",
      ref,
      method: "project.update",
      params: {
        directory: "/p",
        projectID: "equal-native-id",
        patch: { name: "After" },
      },
    }, {
      send() {},
      lease: { id: "socket", signal: new AbortController().signal, defer() {} },
    });
    await first.requests.idle();
    assertEquals(first.receipts.get(key)?.state, "reconciling");
  } finally {
    await first.requests.stop();
    await first.owner.stop();
    await first.db.close();
  }
  assignment = "host";
  const next = open();
  try {
    await next.requests.start();
    await next.requests.idle();
    assertEquals(calls, ["placement:other", "other:effect", "other:read"]);
    assertEquals(next.receipts.get(key)?.scope_instance, "other");
    assertEquals(next.receipts.get(key)?.state, "succeeded");
  } finally {
    await next.requests.stop();
    await next.db.close();
  }
});

test("provider watches and attempts remain on the explicitly selected instance", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const calls: string[] = [];
  const frames: unknown[] = [];
  const changed = new Map<string, () => void>();
  const credentials = new Map<string, string>();
  const backend = (id: string) =>
    stub({
      providers: {
        list: () => {
          calls.push(`${id}:list`);
          const label = credentials.get(id);
          return Promise.resolve(
            label
              ? [{
                id: "key",
                name: "Fixture",
                methods: [],
                connections: [{
                  kind: "credential",
                  id: "same",
                  label,
                  method: "key",
                  needsAuth: false,
                }],
              }]
              : [],
          );
        },
        observe: (listener) => {
          changed.set(id, listener);
          return () => {
            changed.delete(id);
          };
        },
        account: (action) => {
          calls.push(`${id}:account`);
          if (action.kind === "remove") credentials.delete(id);
          return Promise.resolve();
        },
        start: (input) => {
          calls.push(`${id}:start`);
          if (input.kind === "key") {
            credentials.set(id, input.key);
            return Promise.resolve(null);
          }
          const control = new AbortController();
          return Promise.resolve({
            info: {
              kind: "oauth",
              mode: "code",
              url: "https://example.com",
              instructions: "",
              expires: Date.now() + 10_000,
            },
            signal: control.signal,
            status: () => {
              calls.push(`${id}:status`);
              return Promise.resolve("pending");
            },
            complete: () => {
              calls.push(`${id}:complete`);
              return Promise.resolve();
            },
            cancel: () => {
              calls.push(`${id}:cancel`);
              control.abort();
              return Promise.resolve();
            },
          });
        },
      },
    });
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  instances.add({ id: "other", kind: "stub" }, other);
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, host);
  const deferred = new Set<() => void>();
  const request = {
    id: "socket",
    signal: new AbortController().signal,
    defer(release: () => void) {
      deferred.add(release);
      return () => {
        deferred.delete(release);
      };
    },
    publish(frame: unknown) {
      frames.push(frame);
    },
  };
  try {
    for (const instance of ["host", "other"]) {
      await rpc.dispatch("providers.start", {
        instance,
        directory: "/same-path",
        kind: "key",
        integrationID: "key",
        key: `fixture-${instance}`,
      });
    }
    await rpc.dispatch("providers.account", {
      instance: "host",
      kind: "remove",
      integrationID: "key",
      connectionID: "same",
    });
    const otherList = await rpc.dispatch("providers.list", {
      instance: "other",
      directory: "/same-path",
    }) as { connections: { label: string }[] }[];
    assertEquals(otherList[0].connections[0].label, "fixture-other");
    assertEquals(
      await rpc.dispatch("providers.list", {
        instance: "host",
        directory: "/same-path",
      }),
      [],
    );
    await rpc.dispatch("providers.watch", { instance: "other" }, request);
    assert(!changed.has("host"));
    changed.get("other")?.();
    assertEquals(frames, [{ t: "providers.changed", instance: "other" }]);
    const attempt = await rpc.dispatch("providers.start", {
      instance: "other",
      integrationID: "key",
      kind: "oauth",
      methodID: "m",
    }, request) as { id: string };
    assertEquals(
      await rpc.dispatch("providers.status", { id: attempt.id }),
      "pending",
    );
    await rpc.dispatch("providers.complete", {
      id: attempt.id,
      code: "one-time",
    });
    await rpc.dispatch("providers.cancel", { id: attempt.id });
    await assertRejects(() =>
      rpc.dispatch("providers.list", { instance: "missing" })
    );
    assertEquals(calls, [
      "host:start",
      "other:start",
      "host:account",
      "other:list",
      "host:list",
      "other:start",
      "other:status",
      "other:complete",
      "other:cancel",
    ]);
  } finally {
    for (const release of deferred) release();
    await db.close();
  }
});

test("provider changes from stale dialogs cannot reach a successor or another principal", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  let effects = 0;
  const backend = stub({
    providers: {
      list: () => Promise.resolve([]),
      observe: () => () => {},
      start: () => {
        effects++;
        return Promise.resolve(null);
      },
      account: () => {
        effects++;
        return Promise.resolve();
      },
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, backend);
  const rpc = new RpcRegistry(backend, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, backend);
  try {
    await instances.default.start({} as HarnessSink);
    instances.default.connectionState = "connected";
    const signal = new AbortController().signal;
    const execution = { signal, principal: "alice" };
    const request = { id: "socket", signal, defer() {} };
    const captured = {
      directory: "/same-path",
      instance: "host",
      generation: instances.default.providerGeneration,
      principal: await requestFingerprint("principal:alice"),
      integrationID: "same",
    };
    const key = { ...captured, kind: "key", key: "fixture" };
    const remove = { ...captured, kind: "remove", connectionID: "same" };
    await rpc.dispatch("providers.start", key, request, execution);
    await rpc.dispatch("providers.account", remove, request, execution);
    await assertRejects(
      () =>
        rpc.dispatch(
          "providers.start",
          key,
          request,
          { ...execution, principal: "bob" } as typeof execution,
        ),
      OperationFailure,
    );
    instances.default.connectionState = "reconnecting";
    await assertRejects(
      () => rpc.dispatch("providers.account", remove, request, execution),
      OperationFailure,
    );
    assertEquals(effects, 2);
  } finally {
    await instances.default.stop();
    await db.close();
  }
});

test("an attachment recalled on a singleton keeps its origin after a second owner is added", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const id = "tstv1-original";
  const ref = { messageID: "prompt", partID: "native-part" };
  const calls: string[] = [];
  const backend = (owner: string) =>
    stub({
      history: {
        entry: () =>
          Promise.resolve({
            input: "",
            mode: "normal",
            time: 1,
            parts: [{
              kind: "file",
              source: "history",
              ...ref,
              size: 1,
              mime: "image/png",
              name: "image.png",
            }],
          }),
        listHistory: () => Promise.resolve([]),
        attachments: (refs) => {
          calls.push(owner);
          assertEquals(refs, [ref]);
          return Promise.resolve([{
            ref,
            part: {
              kind: "file",
              source: "upload",
              mime: "image/png",
              name: "image.png",
              dataBase64: "AA==",
            },
          }]);
        },
        attachment: () => Promise.reject(new Error("Expected batch read")),
      },
    });
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  assert(owners.scope(instances.default.publication()).claim(id));
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, owners);
  registerHistory(rpc);
  try {
    const entry = await rpc.dispatch("history.prompt", {
      sessionID: id,
      messageID: ref.messageID,
    }) as HistoryEntry;
    const part = entry.parts[0];
    assert(part.kind === "file" && part.source === "history");
    instances.add({ id: "other", kind: "stub" }, other);
    await rpc.dispatch("history.attachments", {
      refs: [{ ...ref, partID: part.partID }],
    });
    assertEquals(calls, ["host"]);
  } finally {
    await db.close();
  }
});
