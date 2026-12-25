// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createIndex,
  createServerResources,
  createState,
  entityFresh,
  lamp,
  SidecarConnection,
  type SidecarState,
} from "@otk/client";
import type { EntityState } from "@otk/protocol";

Deno.test("link loss stales every entity consumer, and reconnect waits for accepted fresh entity publication", () => {
  const servers = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "reconnecting",
      harness: "connected",
      capabilities: [],
      connectionVersion: 1,
    }],
  });
  const connection = new SidecarConnection("http://localhost", {
    status() {},
    frame() {},
  });
  const resources = createServerResources({
    index: createIndex(),
    sidecars: () => ({
      state: servers.state,
      subscribe: servers.subscribe,
      connection: () => connection,
      start() {},
      stop() {},
      add: () => Promise.resolve("local"),
      remove() {},
    }),
  });
  const value: EntityState = {
    kind: "session",
    id: "s",
    state: "working",
    previous: "none",
    counts: { working: 1, blocked: 0, finished: 0, unseen: 0 },
  };
  const project = { ...value, kind: "project", id: "/p" } as const;
  const startup = {
    t: "inbox.lamps",
    epoch: 0,
    generation: "fresh",
    entityRevision: 2,
    entities: { "project:/p": project },
  } as const;
  try {
    const inbox = resources.inbox("local");
    const store = inbox.entities;
    const state = () => lamp(store, "session:s");
    resources.receive("local", startup);
    assertEquals(store.get("project:/p"), project);
    assertEquals(lamp(store, "project:/p"), "none");
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(inbox.state.ready, false);
    assertEquals(store.isStale, true);
    assertEquals(entityFresh(store, "project:/p"), true);
    assertEquals(lamp(store, "project:/p"), "working");

    resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fresh",
      revision: 0,
      entityRevision: 2,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: { ...startup.entities, "session:s": value },
      },
    });
    assertEquals(state(), "working");
    servers.update((s) => s.list[0].status = "reconnecting");
    assertEquals(state(), "none");
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(state(), "none");
    resources.receive("local", {
      t: "inbox.patch",
      generation: "fresh",
      from: 0,
      revision: 1,
      ops: [{ op: "entity.upsert", value }],
    });
    assertEquals(state(), "working");
    servers.update((s) => s.list[0].harness = "reconnecting");
    // The native link is an owner input, not a second browser interpreter:
    // received OTK operations and durable unseen terminals can still be fresh.
    assertEquals(state(), "working");
    resources.receive("local", {
      t: "inbox.patch",
      generation: "fresh",
      from: 1,
      revision: 2,
      ops: [{ op: "entity.upsert", value: { ...value, state: "none" } }],
    });
    assertEquals(state(), "none");
    servers.update((s) => s.list[0].harness = "connected");
    assertEquals(state(), "none");
    resources.receive("local", {
      t: "inbox.patch",
      generation: "fresh",
      from: 2,
      revision: 3,
      ops: [{
        op: "entity.upsert",
        value: { ...value, state: "blocked", cause: "question" },
      }],
    });
    assertEquals(state(), "blocked");

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", {
      t: "inbox.selectedEntity",
      epoch: 0,
      generation: "fresh",
      entityRevision: 3,
      sessionID: value.id,
      value,
    });
    assertEquals(store.get("session:s"), value);
    assertEquals(state(), "none");
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(store.isStale, true);
    assertEquals(entityFresh(store, "session:s"), true);
    assertEquals(entityFresh(store, "project:/p"), false);
    assertEquals(state(), "working");

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", startup);
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(store.isStale, true, "A rejected receipt cannot revive lamps");
    assertEquals(entityFresh(store, "project:/p"), false);

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", { ...startup, entityRevision: 3 });
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(
      entityFresh(store, "project:/p"),
      true,
      "Unchanged values can be fresh evidence",
    );
    assertEquals(lamp(store, "project:/p"), "working");
  } finally {
    resources.stop();
  }
});
