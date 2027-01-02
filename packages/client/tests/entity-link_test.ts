// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createIndex,
  createServerResources,
  createState,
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
    t: "inbox.entities",
    generation: "fresh",
    entityRevision: 2,
    baseline: true,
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
    assertEquals(store.isStale, false);
    assertEquals(lamp(store, "project:/p"), "working");

    resources.receive("local", {
      t: "inbox.snapshot",
      generation: "fresh",
      revision: 0,
      entityRevision: 3,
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
      t: "inbox.entities",
      generation: "fresh",
      entityRevision: 4,
      live: true,
      entities: { "session:s": value },
    });
    assertEquals(state(), "working");
    servers.update((s) => s.list[0].harness = "reconnecting");
    // The native link is an owner input, not a second browser interpreter:
    // received OTK operations and durable unseen terminals can still be fresh.
    assertEquals(state(), "working");
    resources.receive("local", {
      t: "inbox.entities",
      generation: "fresh",
      entityRevision: 5,
      live: true,
      entities: {
        "session:s": {
          ...value,
          state: "none",
          counts: { working: 0, blocked: 0, finished: 0, unseen: 0 },
        },
      },
    });
    assertEquals(state(), "none");
    servers.update((s) => s.list[0].harness = "connected");
    assertEquals(state(), "none");
    resources.receive("local", {
      t: "inbox.entities",
      generation: "fresh",
      entityRevision: 6,
      live: true,
      entities: {
        "session:s": { ...value, state: "blocked", cause: "question" },
      },
    });
    assertEquals(state(), "blocked");

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", {
      t: "inbox.entities",
      generation: "fresh",
      entityRevision: 7,
      entities: { "session:s": value },
      selection: { epoch: 0, sessionID: value.id },
    });
    assertEquals(store.get("session:s"), value);
    assertEquals(state(), "none");
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(store.isStale, false);
    assertEquals(state(), "working");

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", startup);
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(store.isStale, true, "A rejected receipt cannot revive lamps");

    servers.update((s) => s.list[0].status = "reconnecting");
    resources.receive("local", {
      t: "inbox.entities",
      generation: "fresh",
      entityRevision: 7,
      entities: { "project:/p": project },
    });
    servers.update((s) => s.list[0].status = "connected");
    assertEquals(
      store.isStale,
      false,
      "Unchanged values can be fresh evidence",
    );
    assertEquals(lamp(store, "project:/p"), "working");
  } finally {
    resources.stop();
  }
});
