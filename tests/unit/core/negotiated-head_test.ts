// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness } from "@otk/harness";
import type {
  IntentIdentity,
  LoadChunk,
  Message,
  MessagePage,
} from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { register } from "../../../core/features/sessions.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { fixture } from "../../support/config.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";

test("negotiated recent head streams the Inbox cut; legacy and explicit continuation retain their exact bytes", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
    programs: new ProgramStore(db),
  };
  const index = new IndexStore(), sessionID = "tstv1-s";
  const hydrations: string[][] = [];
  let temporarilyUnavailable = true;
  const inbox = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    (ids) => {
      hydrations.push([...ids]);
      if (temporarilyUnavailable) {
        return Promise.reject(new Error("Fixture Inbox metadata unavailable"));
      }
      index.upsertMetadata({
        id: sessionID,
        directory: "/inbox",
        projectID: "native",
        title: "Inbox title",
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
      });
      return Promise.resolve();
    },
  );
  inbox.configureHydration({ inventoryComplete: () => true });
  const rows: Message[] = Array.from({ length: 60 }, (_, n) => ({
    id: `m${n}`,
    sessionID,
    role: "user",
    time: { created: n },
    parts: [],
  }));
  // Deliberately give the body the wrong directory; ancestry is Inbox evidence.
  const source = (before?: string, count = 10): MessagePage => {
    const end = before ? Number(before) : rows.length;
    const start = Math.max(0, end - count);
    const page = fixturePage(sessionID);
    return {
      ...page,
      session: { ...page.session, time: { created: 123, updated: 456 } },
      items: rows.slice(start, end),
      older: start ? String(start) : null,
    };
  };
  const reads: unknown[] = [];
  const backend: Harness = {
    core: {
      kind: "fixture",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.resolve(source().session),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      createSession: () => Promise.reject(new Error("read only")),
      listMessages(_id, opts) {
        const { publish, ...options } = opts;
        reads.push(options);
        const page = source(opts.before, opts.recentHead ? 40 : 10);
        publish?.(page);
        return Promise.resolve(page);
      },
    },
    capabilities: {},
  };
  const legacyRpc = new RpcRegistry(backend, db);
  register(legacyRpc, backend, undefined, undefined, index.hierarchy);
  const rpc = new RpcRegistry(backend, db);
  register(
    rpc,
    backend,
    undefined,
    undefined,
    index.hierarchy,
    undefined,
    undefined,
    undefined,
    inbox,
  );
  const request: IntentIdentity = {
    clientID: "client",
    window: "window",
    key: "fixed",
  };
  const signal = new AbortController().signal;
  const read = async (
    hydration?: 1,
    before?: string,
    socket = true,
    registry = rpc,
  ) => {
    const chunks: LoadChunk[] = [];
    const lease = {
      id: "test-socket",
      signal,
      hydration,
      indexRevision: () => 23,
      defer() {},
      publish: (frame: import("@otk/protocol").ServerFrame) => {
        if (frame.t === "load.chunk") chunks.push(frame);
      },
    };
    const result = await registry.prepare("session.messages", {
      sessionID,
      before,
    })
      .run({
        key: request,
        signal,
        progress() {},
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
        local: (run) => db.write(run),
      }, socket ? lease : undefined) as MessagePage & {
        load: LoadChunk["load"];
      };
    return { chunks, result };
  };
  const legacy = (before?: string) => {
    const page = source(before);
    const load: LoadChunk["load"] = {
      id: request.key,
      scope: { kind: "session-messages", sessionID },
      boundary: { kind: "page", before, limit: 10 },
      generation: "pending",
      revision: 0,
      state: "loading",
    };
    const chunk = { t: "load.chunk", request, epoch: 0 };
    const authority = { ...load, generation: "0:0:fixture", revision: 1 };
    return {
      chunks: [
        { ...chunk, load, data: { kind: "message-page", page: null } },
        { ...chunk, load: authority, data: { kind: "message-page", page } },
      ],
      result: {
        ...page,
        load: { ...authority, revision: 2, state: "complete" as const },
      },
    };
  };
  try {
    await Promise.resolve();
    stores.projects.add("alice", "/inbox");
    const projectID = inbox.projectOrder.store.alias("alice", "/inbox")!;
    const program = inbox.programs!.create("alice", {
      name: "Owner",
      projects: [projectID],
    });
    const task = stores.tasks.create("/inbox", "Owned task", [sessionID]);

    const withoutHead = await read(undefined, undefined, true, legacyRpc);
    const withHead = await read();
    assertEquals(JSON.stringify(withHead), JSON.stringify(withoutHead));
    assertEquals(JSON.stringify(withHead), JSON.stringify(legacy()));
    assertEquals(withHead.result.session.time, { created: 123, updated: 456 });
    assertEquals(hydrations, []);
    const unavailable = await read(1);
    assertEquals(unavailable.result.items, rows.slice(20));
    assertEquals(Object.keys(unavailable.result.ancestors!), ["asOf"]);
    temporarilyUnavailable = false;
    const cold = await read(1);
    const coldChunk = cold.chunks[1].data;
    assert(coldChunk.kind === "message-page" && coldChunk.page?.ancestors);
    assertEquals(Object.keys(coldChunk.page.ancestors), ["asOf"]);
    assertEquals(cold.result.ancestors?.task?.id, task.id);
    assertEquals(hydrations, [[sessionID], [sessionID]]);
    const head = await read(1);
    assertEquals(head.result.items, rows.slice(20));
    const { data, load } = head.chunks[1];
    assert(data.kind === "message-page" && data.page);
    assertEquals(load.boundary, { kind: "page", before: undefined, limit: 40 });
    assertEquals(head.chunks[0].data, { kind: "message-page", page: null });
    const { ancestors } = head.result;
    assert(ancestors);
    assertEquals(data.page.ancestors, ancestors);
    assertEquals(ancestors.asOf.indexRevision, 23);
    assertEquals(ancestors.program?.id, program);
    assertEquals(ancestors.project?.id, "/inbox");
    assertEquals(ancestors.task?.id, task.id);
    assertEquals(head.result.session.directory, "/project");

    const before = head.result.older!;
    assertEquals(
      JSON.stringify(await read(1, before)),
      JSON.stringify(legacy(before)),
    );
    assertEquals(
      (await read(undefined, undefined, false)).result,
      legacy().result,
    );
    assertEquals(reads, [
      { before: undefined, foreground: undefined, retryRecovery: undefined },
      { before: undefined, foreground: undefined, retryRecovery: undefined },
      {
        before: undefined,
        foreground: undefined,
        retryRecovery: undefined,
        recentHead: true,
      },
      {
        before: undefined,
        foreground: undefined,
        retryRecovery: undefined,
        recentHead: true,
      },
      {
        before: undefined,
        foreground: undefined,
        retryRecovery: undefined,
        recentHead: true,
      },
      { before, foreground: undefined, retryRecovery: undefined },
      { before: undefined, foreground: undefined, retryRecovery: undefined },
    ]);
    assertEquals(hydrations, [[sessionID], [sessionID]]);
    stores.tasks.removeSession(task.id, sessionID);
    assertEquals((await read(1)).result.ancestors?.task, null);
    await assertRejects(() =>
      rpc.dispatch("session.messages", { sessionID, hydration: 1 })
    );
    await assertRejects(() =>
      rpc.dispatch("session.messages", { sessionID, recentHead: true })
    );
  } finally {
    inbox.close();
    db.close();
  }
});
