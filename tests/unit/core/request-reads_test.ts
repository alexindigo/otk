// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import type { RequestEvent, ServerFrame, ViewLease } from "@otk/protocol";
import { requestFingerprint } from "@otk/protocol";
import {
  registerAgents,
  registerCommands,
  registerFiles,
  registerHistory,
  registerModels,
  registerPermissions,
  registerQuestions,
  registerResources,
  registerSessions,
  registerUsage,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";
import { fixturePage } from "../../support/message-pages.ts";

test("bounded read chunks retain their ingress view across asynchronous admission", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const session = {
    id: "tstv1-one",
    directory: "/p",
    projectID: "p",
    title: "One",
    time: { created: 1, updated: 1 },
    archived: false,
  };
  const harness = {
    core: {
      getSession: () => Promise.resolve(session),
      listSessions: () =>
        Promise.resolve({
          items: [session],
          older: null,
          generation: "source",
        }),
      listMessages: (_id: string, input: { publish?(page: unknown): void }) => {
        const page = fixturePage(session.id, [], undefined, session);
        input.publish?.(page);
        return Promise.resolve(page);
      },
    },
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, db);
  registerSessions(registry, harness);
  let release = Promise.withResolvers<string>();
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy: cfg().requests,
    fingerprint: async (canonical) => {
      await release.promise;
      return await requestFingerprint(canonical);
    },
    diagnostic: (_id, cause) => console.warn(cause),
  });
  await coordinator.start();
  const chunks: ServerFrame[] = [];
  const events: RequestEvent[] = [];
  let view: ViewLease = {
    epoch: 1,
    directory: "/p",
    selected: session.id,
    crumbs: [],
    rows: [],
  };
  const recipient = {
    send(event: RequestEvent) {
      events.push(event);
    },
    lease: {
      id: "socket",
      signal: new AbortController().signal,
      defer() {},
      view: () => view,
      publish: (frame: ServerFrame) => chunks.push(frame),
    },
  };
  try {
    for (
      const [method, params] of [
        ["session.get", { sessionID: session.id }],
        ["sessions.list", { directory: "/p" }],
        ["session.messages", { sessionID: session.id }],
      ] as const
    ) {
      release = Promise.withResolvers<string>();
      const epoch = view.epoch;
      chunks.length = 0;
      const admission = coordinator.accept("local", {
        t: "request",
        method,
        params,
        ref: {
          id: crypto.randomUUID(),
          key: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          window: coordinator.window().id,
        },
      }, recipient);
      view = { ...view, epoch: epoch + 1, rows: [session.id] };
      release.resolve("fingerprint");
      await admission;
      await coordinator.idle();
      assert(chunks.length > 0, JSON.stringify({ method, events }));
      assertEquals(
        chunks.map((chunk) => chunk.epoch),
        chunks.map(() => epoch),
        method,
      );
    }
  } finally {
    release.resolve("fingerprint");
    await coordinator.stop();
    db.close();
  }
});

test("a read released before dispatch publishes its terminal receipt without native work", async function releaseBeforeDispatch() {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  let calls = 0;
  const harness = {
    core: { listMessages: () => ++calls },
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, db);
  registerSessions(registry, harness);
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    key: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => {
      events.push(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  try {
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "session.messages",
      params: { sessionID: "tstv1-one" },
    }, recipient);
    assertEquals(events.length, 0);
    await coordinator.accept(
      "local",
      { t: "request.release", refs: [ref] },
      recipient,
    );
    await coordinator.idle();
    assertEquals(events.map(({ t }) => t), [
      "request.accepted",
      "request.result",
    ]);
    const result = events[1];
    assert(result.t === "request.result" && !result.outcome.ok);
    assertEquals(result.outcome.error.code, "request.released");
    assertEquals(calls, 0);
  } finally {
    await coordinator.stop();
    db.close();
  }
});

test("every body/catalog read has volatile recovery, target scope and caller cancellation", async () => {
  const cases = [
    ["session.get", { sessionID: "tstv1-one" }],
    ["session.children", { sessionID: "tstv1-one" }],
    ["sessions.list", { directory: "/p" }],
    ["session.messages", { sessionID: "tstv1-one", before: "opaque" }],
    ["models.list", { sessionID: "tstv1-one" }],
    ["agents.list", { sessionID: "tstv1-one", primary: true }],
    ["commands.list", { sessionID: "tstv1-one" }],
    ["resources.list", { sessionID: "tstv1-one" }],
    ["find.files", { sessionID: "tstv1-one", query: "file" }],
    ["usage.get", { sessionID: "tstv1-one", turnID: "turn" }],
    ["history.list", {}],
    ["history.prompt", { sessionID: "tstv1-one", messageID: "prompt-one" }],
    ["history.attachments", {
      refs: [{ messageID: "message", partID: "part" }],
    }],
    ["permission.list", { sessionID: "tstv1-one" }],
    ["question.list", { sessionID: "tstv1-one" }],
  ] as const;
  for (const [method, params] of cases) {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    let observed: AbortSignal | undefined, calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => release = resolve);
    const body = { privateBody: method };
    const read = async (signal?: AbortSignal) => {
      calls++;
      observed = signal;
      await held;
      return body;
    };
    const harness = {
      core: {
        getSession: (_id: string, signal?: AbortSignal) => read(signal),
        listChildren: (_id: string, signal?: AbortSignal) => read(signal),
        identities: (ids: string[]) =>
          Promise.resolve(ids.map((id) => ({ id, directory: "/p" }))),
        listSessions: (_input: unknown, signal?: AbortSignal) => read(signal),
        listMessages: (_id: string, _opts: unknown, signal?: AbortSignal) =>
          read(signal),
      },
      capabilities: {
        models: {
          listModels: (_id: string, signal?: AbortSignal) => read(signal),
        },
        agents: {
          listAgents: (_id: string, _primary: boolean, signal?: AbortSignal) =>
            read(signal),
        },
        commands: {
          listCommands: (_id: string, signal?: AbortSignal) => read(signal),
        },
        resources: {
          listResources: (_id: string, signal?: AbortSignal) => read(signal),
        },
        files: {
          findFiles: (_id: string, _query: string, signal?: AbortSignal) =>
            read(signal),
        },
        usage: {
          getUsage: (_id: string, _turn: string, signal?: AbortSignal) =>
            read(signal),
        },
        history: {
          entry: (_id: string, _message: string, signal?: AbortSignal) =>
            read(signal),
          listHistory: (signal?: AbortSignal) => read(signal),
          attachments: (_ref: unknown, signal?: AbortSignal) => read(signal),
        },
        permissions: {
          listPermissions: (_id: string, signal?: AbortSignal) => read(signal),
        },
        questions: {
          listQuestions: (_id: string, signal?: AbortSignal) => read(signal),
        },
      },
    } as unknown as Harness;
    const active = new Set<string>();
    const registry = new RpcRegistry(harness, db, (owner, running) => {
      if (running) active.add(owner);
      else active.delete(owner);
    });
    for (
      const register of [
        registerSessions,
        registerModels,
        registerAgents,
        registerCommands,
        registerResources,
        registerFiles,
        registerUsage,
        registerHistory,
        registerPermissions,
        registerQuestions,
      ]
    ) register(registry, harness);
    const receipts = new Requests(db);
    const coordinator = new RequestCoordinator({
      registry,
      receipts,
      policy: cfg().requests,
    });
    await coordinator.start();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: coordinator.window().id,
    };
    const events: RequestEvent[] = [];
    const accepted = Promise.withResolvers<number>();
    const recipient = {
      send(event: RequestEvent) {
        events.push(event);
        if (event.t === "request.accepted") accepted.resolve(calls);
      },
      lease: {
        id: "socket",
        signal: new AbortController().signal,
        defer() {},
        view: () => ({ epoch: 1, directory: "/p", crumbs: [], rows: [] }),
      },
    };
    try {
      assertEquals(registry.policy(method)?.kind, "read", method);
      assertEquals(registry.policy(method)?.receipt(body), undefined);
      await coordinator.accept(
        "local",
        { t: "request", ref, method, params },
        recipient,
      );
      const callsAtAdmission = await accepted.promise;
      assertEquals(events[0].t, "request.accepted");
      assertEquals(callsAtAdmission, 0);
      await coordinator.accept(
        "local",
        { t: "request", ref, method, params },
        recipient,
      );
      // A macrotask begins the held read after acceptance.
      await new Promise((resolve) => setTimeout(resolve, 10));
      assertEquals(calls, 1, method);
      assert(observed instanceof AbortSignal, method);
      assertEquals(
        active.size,
        0,
        `${method} must yield digest pressure while waiting`,
      );
      await coordinator.accept(
        "local",
        { t: "request.release", refs: [ref] },
        recipient,
      );
      assertEquals(observed.aborted, true, method);
      release();
      await coordinator.idle();
      const receipt = receipts.get({
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      })!;
      assertEquals(receipt.state, "released");
      assertEquals(receipt.receipt_json, null);
      assertEquals(events.some((event) => event.t === "request.result"), false);
    } finally {
      release();
      await coordinator.stop();
      db.close();
    }
  }
});
