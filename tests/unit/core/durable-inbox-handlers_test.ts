// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { type Harness, NativeResultHandoff } from "@otk/harness";
import {
  entityKey,
  type HydrationCheckParams,
  type IndexMetadata,
  type OpenedEcho,
  type RequestEvent,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@otk/protocol";
import {
  Checkouts,
  Finishes,
  type OtkDb,
  ProjectOrderStore,
  Projects,
  ProjectTemplates,
  requestReadProjections,
  Seen,
  type StoreQueries,
  Tasks,
  type WriterPublication,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import type { ApplicationWrite } from "../../../core/storage/durable-commands.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { projectInboxAcks } from "../../../core/storage/inbox-acks.ts";
import { inboxObserverAcks } from "../../../core/storage/inbox-observer-commands.ts";
import { projectMetadataAcks } from "../../../core/storage/project-metadata-commands.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";

/** Other Inbox stores have not cut over. Their fixture reads are WAL-backed
 * too; any write besides the unrelated identity bootstrap is a test failure. */
function servingDb(queries: StoreQueries): OtkDb {
  return {
    availability: { status: () => ({ degraded: false }) },
    connection: {
      prepare(sql: string) {
        return {
          get: (
            ...params: Parameters<StoreQueries["get"]> extends
              [string, ...infer P] ? P : never
          ) => queries.get(sql, ...params),
          all: (
            ...params: Parameters<StoreQueries["all"]> extends
              [string, ...infer P] ? P : never
          ) => queries.all(sql, ...params),
        };
      },
    },
    write() {
      throw new Error("Unexpected serving inbox writer");
    },
  } as unknown as OtkDb;
}

const user = "alice";
const directory = "/checkout";
const root = "tstv1-root";
const helper = "tstv1-helper";
const separate = "tstv1-separate";
const foreign = "tstv1-foreign";

function session(id: string, extra?: Partial<IndexMetadata>): IndexMetadata {
  return {
    id,
    directory,
    projectID: "p",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 20,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}

test("Inbox publishes an acknowledgeable terminal only after the real finish commit", async function finishBeforePublication() {
  const row = session("tstv1-finish-commit", {
    activity: { terminal: 20, runID: "old", outcome: "succeeded" },
  });
  const other = session("tstv1-independent-work");
  const key = entityKey("session", row.id);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = Promise.withResolvers<number>();
  const errors: unknown[] = [];
  const index = new IndexStore();
  index.projectAuthority("current");
  let inbox: InboxFeature | undefined;
  let requests: RequestCoordinator | undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("inbox-finish-before-publication-"),
    busyms: 0,
    reads(queries) {
      return {
        db: servingDb(queries),
        checkouts: new Checkouts(queries),
        finishes: new Finishes(queries),
        order: new ProjectOrderStore(queries),
        projects: new Projects(queries),
        requests: requestReadProjections(queries),
        seen: new Seen(queries),
        tasks: new Tasks(queries),
        templates: new ProjectTemplates(queries),
      };
    },
    apply(publication): undefined {
      if (publication.name === "projectOrderAdmission") {
        return inbox?.applyProjectOrder(publication.value);
      }
      const { finishes, projects, seen, tasks } = store.read;
      if (publication.name === "inbox.observeActivity") {
        return inboxObserverAcks(projects, tasks, finishes)(publication);
      }
      if (publication.name === "projects.materialize") {
        return projectMetadataAcks(projects)(publication);
      }
      return projectInboxAcks(tasks, seen, (principal, echo) => {
        inbox?.publishOpened(principal, echo);
      })(publication);
    },
  });
  try {
    await store.execute({
      name: "startupHistory",
      input: {
        instance: "host",
        firstSeen: 1,
        rows: [{ id: row.id, terminal: 20 }],
      },
    });
    const feature = inbox = new InboxFeature(
      store.read,
      index,
      user,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async execute(command, lane) {
          if (
            command.name === "inbox.observeActivity" &&
            command.input.session === row.id && command.input.terminal === 30
          ) {
            held.resolve();
            await release.promise;
          }
          return await store.execute(command, lane);
        },
        diagnostic(error) {
          errors.push(error);
        },
      },
    );
    await feature.ready();
    await index.upsert(row);
    await index.upsert(other);
    await feature.joinAcknowledgedObservations();
    const rpc = new RpcRegistry({
      core: {
        identities: (ids: string[]) =>
          Promise.resolve(ids.flatMap((id) => index.getMetadata(id) ?? [])),
      },
    } as unknown as Harness, store.read.db);
    feature.register(rpc);
    const coordinator = requests = new RequestCoordinator({
      registry: rpc,
      receipts: new DurableStorageRequests(new DurableRequestRepository(store)),
      policy: cfg().requests,
    });
    await coordinator.start();
    const acknowledge = async function acknowledge(
      terminal: number,
      runID: string,
    ) {
      const settled = Promise.withResolvers<RequestEvent>();
      await coordinator.accept(user, {
        t: "request",
        ref: {
          id: crypto.randomUUID(),
          key: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          window: coordinator.window().id,
        },
        method: "sessions.seen",
        params: { sessionID: row.id, terminal, runID },
      }, {
        send(event) {
          if (event.t === "request.result") settled.resolve(event);
        },
        lease: {
          id: "inbox-finish-fixture",
          signal: new AbortController().signal,
          defer() {},
        },
      });
      const result = await bounded("seen completion", settled.promise);
      assert(result.t === "request.result" && result.outcome.ok);
      assertEquals(result.outcome.result, terminal);
    };
    await acknowledge(20, "old");
    feature.listen((frame) => {
      if (frame.t !== "inbox.patch") return;
      for (const op of frame.ops) {
        if (
          op.op === "entity.upsert" && op.value.id === row.id &&
          op.value.terminal === 30
        ) first.resolve(store.read.finishes.token(row.id));
      }
    });
    await index.upsert({
      ...row,
      activity: {
        terminal: 30,
        runID: "new",
        outcome: "failed",
        terminalOrigin: "live",
      },
    });
    await bounded("terminal-only observation reached writer", held.promise);
    await index.upsert({
      ...other,
      activity: { work: { fresh: true, keys: ["running"] } },
    });
    assertEquals(store.read.finishes.token(row.id), 20);
    assertEquals(feature.states.get(key)?.terminal, 20);
    assertEquals(feature.states.get(key)?.counts.unseen, 0);
    assertEquals(
      feature.states.get(entityKey("session", other.id))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("checkout", directory))?.counts.unseen,
      0,
    );

    release.resolve();
    assertEquals(
      await bounded("first terminal publication", first.promise),
      30,
    );
    assertEquals(feature.states.get(key)?.outcome, "failed");
    assertEquals(feature.states.get(key)?.runID, "new");
    assertEquals(feature.states.get(key)?.counts.unseen, 1);
    await acknowledge(30, "new");
    assertEquals(store.read.seen.runTerminal(user, row.id, "new"), 30);
    assertEquals(feature.states.get(key)?.counts.unseen, 0);
    await feature.joinAcknowledgedObservations();
    assertEquals(errors, []);
  } finally {
    release.resolve();
    try {
      await requests?.stop();
      await inbox?.close();
    } finally {
      await store.close();
    }
  }
});

test("serving tasks and Seen handlers apply committed owner facts and terminal receipts through the real writer", async function servingInboxHandlers() {
  let apply:
    | ((publication: WriterPublication<ApplicationWrite>) => undefined)
    | undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("serving-inbox-"),
    busyms: 0,
    reads(queries) {
      const db = servingDb(queries);
      const projects = new Projects(queries);
      projects.materialize = () => {}; // not part of this worker slice
      return {
        db,
        projects,
        order: new ProjectOrderStore(queries),
        tasks: new Tasks(queries),
        seen: new Seen(queries),
        templates: new ProjectTemplates(queries),
        finishes: new Finishes(queries),
        requests: requestReadProjections(queries),
      };
    },
    apply: (publication) => apply?.(publication),
  });
  const { db, tasks, seen } = store.read;
  let inbox: InboxFeature | undefined;
  let requests: RequestCoordinator | undefined;
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closeDispatched = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const commands: string[] = [];
  let beforeCommand: (
    command: Parameters<typeof store.execute>[0],
  ) => void | Promise<void> = () => {};
  let beforeIdentities: (ids: string[]) => void | Promise<void> = () => {};
  try {
    await store.execute({
      name: "projectOrderAdmission",
      input: {
        user,
        directories: [directory, "/other"],
        revised: [],
        replay: false,
        evidence: { completeIdentity: [] },
      },
    });
    await store.execute({
      name: "startupHistory",
      input: {
        instance: "host",
        firstSeen: 1,
        rows: [
          { id: root, terminal: 20 },
          { id: helper, parentID: root, terminal: 19 },
        ],
      },
    });
    const rows = [
      session(root, {
        activity: { runID: "run-root", terminal: 20, outcome: "succeeded" },
      }),
      session(helper, {
        parentID: root,
        activity: { runID: "run-helper", terminal: 19, outcome: "succeeded" },
      }),
      session(separate),
      session(foreign, { directory: "/other" }),
    ];
    const index = new IndexStore();
    index.projectAuthority("current");
    index.reset(rows);
    const feature = inbox = new InboxFeature(
      store.read,
      index,
      user,
      () => Promise.resolve([]),
    );
    const rpc = new RpcRegistry({
      core: {
        identities: async (ids: string[]) => {
          await beforeIdentities(ids);
          return rows.filter(({ id }) => ids.includes(id));
        },
      },
    } as unknown as Harness, db);
    feature.register(rpc);
    const echoes: OpenedEcho[] = [];
    const sequence: string[] = [];
    const statesAtAck: (string | undefined)[] = [];
    const applyFacts = projectInboxAcks(
      tasks,
      seen,
      (principal, echo) => feature.publishOpened(principal, echo),
    );
    const applyActivity = inboxObserverAcks(
      store.read.projects,
      tasks,
      store.read.finishes,
    );
    apply = (publication) => {
      applyFacts(publication);
      if (publication.name === "inbox.observeActivity") {
        applyActivity(publication);
      }
      if (publication.name === "projects.visit") {
        for (const change of publication.value.changes) {
          store.read.projects.publishCommitted(change);
        }
        sequence.push(publication.name);
      }
      if (publication.name === "projects.templates") {
        for (const change of publication.value.changes) {
          store.read.templates.publishCommitted(change);
        }
        sequence.push(publication.name);
      }
      const { value } = publication;
      if (
        value && typeof value === "object" && "tasks" in value &&
        "seen" in value
      ) {
        sequence.push(publication.name);
        statesAtAck.push(store.read.requests.get(value.record)?.state);
      }
      return undefined;
    };
    feature.listen((frame) => {
      if (frame.t === "inbox.opened") echoes.push(...frame.echoes);
    });
    const receipts = new DurableStorageRequests(
      new DurableRequestRepository({
        read: store.read,
        async execute(command, lane) {
          if (!command.name.startsWith("requests.")) {
            commands.push(command.name);
          }
          await beforeCommand(command);
          return await store.execute(command, lane);
        },
      }),
    );
    const coordinator = () =>
      new RequestCoordinator({
        registry: rpc,
        receipts,
        policy: cfg().requests,
      });
    let current = requests = coordinator();
    await current.start();
    const clientID = crypto.randomUUID();
    const recipient = (
      events: RequestEvent[],
      onResult?: (event: RequestEvent) => void,
    ) => ({
      send(event: RequestEvent) {
        events.push(event);
        if (event.t === "request.result") {
          sequence.push("result");
          onResult?.(event);
        }
      },
      lease: {
        id: "inbox-fixture",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    const submit = async function submit<M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
    ) {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window: current.window().id,
      };
      const key = { principal: user, client_id: clientID, intent_key: ref.key };
      const events: RequestEvent[] = [];
      const settled = Promise.withResolvers<RequestEvent>();
      await current.accept(
        user,
        { t: "request", ref, method, params },
        recipient(events, settled.resolve),
      );
      return { ref, key, events, settled: settled.promise };
    };
    const complete = async function complete<M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
    ) {
      const request = await submit(method, params);
      await current.idle();
      const result = request.events.at(-1);
      assert(
        result?.t === "request.result" && result.outcome.ok,
        JSON.stringify({ method, result }),
      );
      assertEquals(receipts.get(request.key)?.seq, result.seq);
      assertEquals(receipts.get(request.key)?.state, "succeeded");
      return {
        ...request,
        value: result.outcome.result as RpcResult<M>,
        projection: result.outcome.taskProjection,
      };
    };
    beforeCommand = (command) => {
      if (command.name !== "tasks.create") return;
      dispatched.resolve();
      return release.promise;
    };
    const creating = await submit("tasks.create", {
      directory,
      name: "Root task",
      sessions: [root],
    });
    await bounded("task command dispatch", dispatched.promise);
    assertEquals(receipts.get(creating.key)?.state, "running");
    assertEquals(await rpc.dispatch("tasks.list", { directory }), []);
    assertEquals(feature.get().tasks, []);
    assertEquals(sequence, []);
    const seq = receipts.get(creating.key)!.seq;
    // Mutates inside the worker before CAS. Neither the insert nor its pending
    // facts can survive the rejected transaction, and valid completion follows.
    await assertRejects(
      () =>
        store.execute({
          name: "tasks.create",
          input: {
            key: creating.key,
            expectedSeq: seq + 1,
            directory,
            name: "Rollback",
            sessions: [root],
          },
        }),
      Error,
      "Request sequence conflict",
    );
    assertEquals(await rpc.dispatch("tasks.list", { directory }), []);
    assertEquals(receipts.get(creating.key)?.seq, seq);
    assertEquals(sequence, []);
    release.resolve();
    await current.idle();
    assertEquals(sequence, ["tasks.create", "result"]);
    const created = creating.events.at(-1);
    assert(created?.t === "request.result" && created.outcome.ok);
    const task = created.outcome.result as RpcResult<"tasks.create">;
    assertEquals(feature.get().tasks, [task]);
    assertEquals(receipts.get(creating.key)?.receipt_kind, "task");
    beforeCommand = () => {};

    const rejected = await submit("tasks.addSession", {
      id: task.id,
      sessionID: foreign,
    });
    await current.idle();
    const bad = rejected.events.at(-1);
    assert(bad?.t === "request.result" && !bad.outcome.ok);
    assertEquals(bad.outcome.error.code, "request.params");
    assertEquals(commands.includes("tasks.addSession"), false);

    const other =
      (await complete("tasks.promote", { sessionID: separate })).value;
    assertEquals(
      (await complete("tasks.promote", { sessionID: separate })).value,
      other,
    );
    assertEquals(
      (await complete("tasks.rename", { id: task.id, name: "Renamed" }))
        .projection?.inbox.tasks[0]?.name,
      "Renamed",
    );
    assertEquals(
      (await complete("tasks.reorder", { directory, ids: [other.id, task.id] }))
        .value.map(({ id }) => id),
      [other.id, task.id],
    );
    const moved = await complete("tasks.moveSession", {
      id: other.id,
      sessionID: separate,
      destination: { kind: "task", id: task.id },
    });
    assertEquals(moved.value?.id, task.id);
    assertEquals(
      moved.projection?.inbox.tasks.map(({ sessions }) => sessions),
      [[], [root, separate]],
    );
    await complete("tasks.removeSession", { id: task.id, sessionID: separate });
    await complete("tasks.addSession", { id: other.id, sessionID: separate });
    await complete("tasks.sessions", { id: other.id, sessions: [] });
    assertEquals(tasks.owner(separate), undefined);

    const opened = await complete("sessions.opened", {
      sessionID: helper,
      opened: true,
    });
    assertEquals(feature.sessionOpenMark(helper), "open");
    assertEquals(echoes, [{
      sessionID: helper,
      request: { clientID, key: opened.ref.key },
    }]);
    assertEquals(
      (await complete("sessions.seen", {
        sessionID: root,
        runID: "old",
        terminal: 20,
      })).value,
      0,
    );
    assertEquals(seen.runTerminal(user, root, "old"), 0);
    assertEquals(
      (await complete("sessions.seen", {
        sessionID: root,
        runID: "run-root",
        terminal: 20,
      })).value,
      20,
    );
    assertEquals(seen.runTerminal(user, root, "run-root"), 20);
    assertEquals(
      feature.states.get(entityKey("session", root))?.counts.unseen,
      0,
    );
    assertEquals(
      (await complete("sessions.acknowledge", {
        scope: "subtree",
        sessionID: root,
      })).value,
      { sessions: [{ sessionID: helper, terminal: 19, runID: "run-helper" }] },
    );
    assertEquals(seen.runTerminal(user, helper, "run-helper"), 19);
    assertEquals(feature.sessionOpenMark(helper), "open");

    const closed = await complete("tasks.close", { id: task.id });
    assertEquals(closed.value, null);
    assertEquals(closed.projection?.inbox.tasks[0]?.closed, true);
    assertEquals(seen.explicitlyClosed(user, helper), true);
    assertEquals(receipts.get(closed.key)?.receipt_kind, "task-closed");
    const reopened = (await complete("tasks.open", {
      id: task.id,
      sessionID: helper,
      explicit: true,
      closeRevision: 1,
    })).value;
    assertEquals([
      reopened.closed,
      reopened.reopenSession,
      feature.sessionOpenMark(helper),
    ], [undefined, helper, "open"]);
    assertEquals(new Set(statesAtAck), new Set(["succeeded"]));

    // Close is independent of membership edits. When a preceding commit adds
    // an already opened root, the stale worker snapshot must roll back and
    // recapture its native family before clearing both explicit marks.
    await complete("sessions.opened", { sessionID: separate, opened: true });
    let closeAttempts = 0;
    beforeCommand = (command) => {
      if (command.name === "tasks.close" && ++closeAttempts === 1) {
        closeDispatched.resolve();
        return releaseClose.promise;
      }
    };
    const closing = await submit("tasks.close", { id: task.id });
    await bounded(
      "close captured its original anchors",
      closeDispatched.promise,
    );
    const adding = await submit("tasks.addSession", {
      id: task.id,
      sessionID: separate,
    });
    const added = await bounded("independent membership edit", adding.settled);
    assert(added.t === "request.result" && added.outcome.ok);
    assertEquals(seen.explicitlyClosed(user, helper), false);
    assertEquals(seen.explicitlyClosed(user, separate), false);
    const beforeCloseAcks = sequence.filter((entry) =>
      entry === "tasks.close"
    ).length;
    releaseClose.resolve();
    const closedAfterRace = await bounded(
      "close retried stale roster",
      closing.settled,
    );
    assert(
      closedAfterRace.t === "request.result" && closedAfterRace.outcome.ok,
    );
    assertEquals(closedAfterRace.outcome.result, null);
    assertEquals(closeAttempts, 2);
    assertEquals(
      sequence.filter((entry) => entry === "tasks.close").length,
      beforeCloseAcks + 1,
    );
    assertEquals(seen.explicitlyClosed(user, helper), true);
    assertEquals(seen.explicitlyClosed(user, separate), true);
    assertEquals(tasks.get(task.id).closeRevision, 2);
    assertEquals(receipts.get(closing.key)?.receipt_kind, "task-closed");

    const reopenByActivity = async function reopenByActivity(
      closeRevision: number,
    ) {
      await store.execute({
        name: "inbox.observeActivity",
        input: {
          session: helper,
          reopen: { id: task.id, root, closeRevision },
          reactivate: [],
        },
      });
      assertEquals(tasks.get(task.id).reopenSession, helper);
      assertEquals(tasks.get(task.id).sessions, [root, separate]);
    };

    await reopenByActivity(2);
    const openedChanges: boolean[] = [];
    const stopOpened = seen.listen(({ session, opened }) => {
      if (session === helper && opened !== undefined) {
        openedChanges.push(opened);
      }
    });
    try {
      for (const legacy of [true, false]) {
        const closeRevision = tasks.get(task.id).closeRevision!;
        const held = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        if (legacy) {
          beforeIdentities = async (ids) => {
            if (!ids.includes(helper)) return;
            held.resolve();
            await resume.promise;
          };
        } else {
          beforeCommand = async (command) => {
            if (command.name !== "sessions.opened") return;
            held.resolve();
            await resume.promise;
          };
        }
        const stale = await submit("sessions.opened", {
          sessionID: helper,
          opened: true,
          ...(legacy ? {} : { task: { id: task.id, closeRevision } }),
        });
        const echoCount = echoes.length;
        try {
          await bounded("Open reached its held edge", held.promise);
          const close = await submit("tasks.close", { id: task.id });
          const result = await bounded("Close overtook Open", close.settled);
          assert(result.t === "request.result" && result.outcome.ok);
          assertEquals(tasks.get(task.id).closed, true);
          if (!legacy) await reopenByActivity(closeRevision + 1);
        } finally {
          beforeIdentities = () => {};
          beforeCommand = () => {};
          resume.resolve();
        }
        const result = await bounded("stale Open settled", stale.settled);
        assert(result.t === "request.result" && result.outcome.ok);
        assertEquals(result.outcome.result, false);
        assertEquals(receipts.get(stale.key)?.state, "succeeded");
        // No positive Seen notification or successful Open attribution.
        assertEquals(openedChanges, []);
        assertEquals(echoes.length, echoCount);
        assertEquals(seen.openGeneration(user, helper), undefined);
        if (legacy) await reopenByActivity(closeRevision + 1);
        const selected = await rpc.dispatch("tasks.select", { id: task.id });
        assertEquals(selected, { task: tasks.get(task.id) });

        const replay: RequestEvent[] = [];
        const attempts = commands.length;
        await current.accept(user, {
          t: "request.resume",
          items: [{ ref: { ...stale.ref, id: crypto.randomUUID() }, after: 0 }],
        }, recipient(replay));
        await current.idle();
        const replayed = replay.at(-1);
        assert(replayed?.t === "request.result" && replayed.outcome.ok);
        assertEquals(replayed.outcome.result, false);
        assertEquals(commands.length, attempts);
      }
      const fresh = await complete("sessions.opened", {
        sessionID: helper,
        opened: true,
        task: { id: task.id, closeRevision: tasks.get(task.id).closeRevision! },
      });
      assertEquals(fresh.value, true);
      assertEquals(openedChanges, [true]);
      assertEquals(echoes.at(-1), {
        sessionID: helper,
        request: { clientID, key: fresh.ref.key },
      });
      const selected = await rpc.dispatch("tasks.select", {
        id: task.id,
      }) as RpcResult<"tasks.select">;
      assertEquals(selected?.sessionID, helper);
    } finally {
      stopOpened();
    }

    // Replay after replacing the coordinator returns original metadata, not a
    // task's latest edited row, and does not enqueue the effect again.
    await current.stop();
    current = requests = coordinator();
    await current.start();
    const replay: RequestEvent[] = [];
    const beforeReplay = commands.length;
    await current.accept(user, {
      t: "request.resume",
      items: [{ ref: { ...creating.ref, id: crypto.randomUUID() }, after: 0 }],
    }, recipient(replay));
    await current.idle();
    const result = replay.at(-1);
    assert(result?.t === "request.result" && result.outcome.ok);
    assertEquals(result.outcome.result, task);
    assertEquals(commands.length, beforeReplay);

    const visit = await complete("projects.visit", { directory, active: true });
    assertEquals(visit.value?.added, true);
    assertEquals(store.read.projects.get(user, directory), visit.value);
    assertEquals(sequence.slice(-2), ["projects.visit", "result"]);

    const templateEvents: string[][] = [];
    const stopTemplates = store.read.templates.listen(() =>
      templateEvents.push(store.read.templates.list())
    );
    try {
      const templates = ["/workspace/{project}"];
      assertEquals(
        (await complete("projects.templates", { templates })).value,
        templates,
      );
      assertEquals(templateEvents, [templates]);
      assertEquals(sequence.slice(-2), ["projects.templates", "result"]);
      await complete("projects.templates", { templates });
      assertEquals(templateEvents, [templates]);
    } finally {
      stopTemplates();
    }
  } finally {
    release.resolve();
    releaseClose.resolve();
    await requests?.stop();
    inbox?.close();
    await store.close();
  }
});

test("project rank commits before a reset row enters the aggregate index", async function rankBeforeIndexReset() {
  const row = session("tstv1-rank-fence", { directory: "/rank-before-index" });
  const next = session("tstv1-rank-fence-next", {
    directory: "/a-rank-before-index",
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const firstPublication = Promise.withResolvers<boolean>();
  const errors: unknown[] = [];
  const index = new IndexStore();
  let inbox: InboxFeature | undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("inbox-rank-before-index-"),
    busyms: 0,
    reads(queries) {
      return {
        checkouts: new Checkouts(queries),
        finishes: new Finishes(queries),
        order: new ProjectOrderStore(queries),
        projects: new Projects(queries),
        seen: new Seen(queries),
        tasks: new Tasks(queries),
        templates: new ProjectTemplates(queries),
      };
    },
    apply(publication): undefined {
      if (publication.name === "projectOrderAdmission") {
        return inbox!.applyProjectOrder(publication.value);
      }
      if (publication.name === "projects.materialize") {
        return projectMetadataAcks(store.read.projects)(publication);
      }
      return undefined;
    },
  });
  function beforeCommand(command: Parameters<typeof store.execute>[0]) {
    if (
      command.name === "projectOrderAdmission" && command.input.user === user &&
      command.input.directories.includes(row.directory)
    ) {
      held.resolve();
      return release.promise;
    }
  }
  function hasCommittedRank() {
    return store.read.order.list(user).some(({ directories }) =>
      directories.includes(row.directory)
    );
  }
  const stop = index.listen(function observeResetRow(frame) {
    const containsRow = frame.t === "index.snapshot"
      ? frame.entries.some(({ id }) => id === row.id)
      : frame.t === "index.patch" &&
        frame.ops.some((op) => op.op === "upsert" && op.entry.id === row.id);
    if (containsRow) firstPublication.resolve(hasCommittedRank());
  });
  try {
    inbox = new InboxFeature(
      store.read,
      index,
      user,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async execute(command, lane) {
          await beforeCommand(command);
          return await store.execute(command, lane);
        },
        diagnostic(error) {
          errors.push(error);
        },
      },
    );
    await inbox.ready();
    index.reset([row, next]);
    await bounded("new directory rank reached worker dispatch", held.promise);
    assertEquals(hasCommittedRank(), false);
    assertEquals(
      index.snapshotEntry(row.id),
      undefined,
      "the aggregate index must not expose the row before its rank commits",
    );
    assertEquals(
      index.snapshot().entries.some(({ id }) => id === row.id),
      false,
    );
    release.resolve();
    assertEquals(
      await bounded(
        "first aggregate index publication",
        firstPublication.promise,
      ),
      true,
      "the first index event carrying the row must see its rank in WAL",
    );
    assertEquals(
      store.read.order.list(user).map(({ root }) => root),
      [row.directory, next.directory],
      "the WAL ranks must follow index submission order, not path order",
    );
    await inbox.joinAcknowledgedObservations();
    assertEquals(index.snapshotEntry(row.id)?.directory, row.directory);
    assertEquals(errors, []);
  } finally {
    release.resolve();
    stop();
    try {
      await inbox?.close();
    } finally {
      await store.close();
    }
  }
});

test("first saved project waits for rank in the Inbox baseline and hydration roster", async function firstSavedProjectWaitsForRank() {
  const path = "/first-saved-project";
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<RequestEvent>();
  const patchRanks: (string | undefined)[] = [];
  const errors: unknown[] = [];
  let inbox: InboxFeature | undefined;
  let requests: RequestCoordinator | undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("inbox-first-saved-project-"),
    busyms: 0,
    reads(queries) {
      return {
        db: servingDb(queries),
        checkouts: new Checkouts(queries),
        finishes: new Finishes(queries),
        order: new ProjectOrderStore(queries),
        projects: new Projects(queries),
        requests: requestReadProjections(queries),
        seen: new Seen(queries),
        tasks: new Tasks(queries),
        templates: new ProjectTemplates(queries),
      };
    },
    apply(publication): undefined {
      const { projects, tasks, finishes } = store.read;
      if (publication.name === "projectOrderAdmission") {
        return inbox!.applyProjectOrder(publication.value);
      }
      if (publication.name === "projects.inactive") {
        return inboxObserverAcks(projects, tasks, finishes)(publication);
      }
      if (publication.name === "projects.materialize") {
        return projectMetadataAcks(projects)(publication);
      }
    },
  });
  try {
    const feature = inbox = new InboxFeature(
      store.read,
      new IndexStore(),
      user,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async execute(command, lane) {
          if (
            command.name === "projectOrderAdmission" &&
            command.input.user === user &&
            command.input.directories.includes(path)
          ) {
            held.resolve();
            await release.promise;
          }
          return await store.execute(command, lane);
        },
        diagnostic(error) {
          errors.push(error);
        },
      },
    );
    await feature.ready();
    await feature.joinAcknowledgedObservations();
    assertEquals(store.read.projects.find(user, path), undefined);
    assertEquals(store.read.order.alias(user, path), undefined);

    feature.configureHydration({
      inventoryComplete: () => true,
      schedule(step) {
        let canceled = false;
        queueMicrotask(() => {
          if (!canceled) step();
        });
        return () => {
          canceled = true;
        };
      },
    });
    const roster: HydrationCheckParams = {
      scopes: [{ scope: { kind: "programsAndProjects" } }],
    };
    // The first demand starts the empty roster rebuild, before the mutation.
    assertEquals(
      (await feature.checkHydration(roster)).results[0].kind,
      "unconfirmed",
    );

    const readPublications = async function readPublications() {
      const { inbox } = await feature.baseline();
      const [result] = (await feature.checkHydration(roster)).results;
      assert(result?.kind === "changed", JSON.stringify(result));
      return {
        baseline: inbox.projects.find((project) => project.directory === path),
        shared: feature.get().projects.find((project) =>
          project.directory === path
        ),
        roster: result.page.rows.flatMap((row) =>
          row.kind === "project" && row.id === path ? [row.value.project] : []
        ),
      };
    };
    const absent = { baseline: undefined, shared: undefined, roster: [] };
    assertEquals(await readPublications(), absent);
    feature.listen((frame) => {
      if (
        frame.t === "inbox.patch" &&
        frame.ops.some((op) =>
          op.op === "project.upsert" && op.project.directory === path
        )
      ) patchRanks.push(store.read.order.alias(user, path));
    });

    const rpc = new RpcRegistry({} as Harness, store.read.db);
    feature.register(rpc);
    const coordinator = requests = new RequestCoordinator({
      registry: rpc,
      receipts: new DurableStorageRequests(
        new DurableRequestRepository({
          read: store.read,
          execute: (command, lane) => store.execute(command, lane),
        }),
      ),
      policy: cfg().requests,
    });
    await coordinator.start();
    await coordinator.accept(user, {
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: coordinator.window().id,
      },
      method: "projects.inactive",
      params: { directory: path, inactive: true },
    }, {
      send(event) {
        if (event.t === "request.result") settled.resolve(event);
      },
      lease: {
        id: "first-saved-project",
        signal: new AbortController().signal,
        defer() {},
      },
    });

    await bounded("first saved project reached rank admission", held.promise);
    const saved = store.read.projects.find(user, path);
    assert(saved?.inactive, "the project record itself is already committed");
    assertEquals(store.read.order.alias(user, path), undefined);
    const before = await bounded(
      "Inbox reads while rank is held",
      readPublications(),
    );
    assertEquals(patchRanks, [], "the legacy patch already waits for rank");

    release.resolve();
    const result = await bounded("project inactive result", settled.promise);
    assert(result.t === "request.result" && result.outcome.ok);
    await feature.joinAcknowledgedObservations();
    const rank = store.read.order.alias(user, path);
    assert(rank);
    assertEquals(await readPublications(), {
      baseline: saved,
      shared: saved,
      roster: [saved],
    });
    assertEquals(patchRanks, [rank]);
    assertEquals(errors, []);
    assertEquals(
      before,
      absent,
      "Inbox must not expose a saved project before its rank",
    );
  } finally {
    release.resolve();
    try {
      await requests?.stop();
    } finally {
      try {
        await inbox?.close();
      } finally {
        await store.close();
      }
    }
  }
});

test("index rank admission leaves committed rows intact on failure and ignores stale keys", async function fenceIndexRankAdmission() {
  const row = session("tstv1-rank-stale", { directory: "/ranked" });
  const pending = new Map<string, PromiseWithResolvers<boolean>>();
  const ranked = new Set([row.directory]);
  const index = new IndexStore();
  index.bindDirectoryAdmission(() => ({
    current: () => true,
    committed: (directory) => ranked.has(directory),
    admit(directories) {
      const [directory] = directories;
      const ack = Promise.withResolvers<boolean>();
      pending.set(directory, ack);
      return ack.promise;
    },
  }));
  assertEquals(index.upsert(row), undefined);
  const failed = index.upsert({ ...row, directory: "/failed" });
  assertEquals(index.snapshotEntry(row.id)?.directory, "/ranked");
  pending.get("/failed")!.reject(new Error("rank commit failed"));
  await assertRejects(async () => await failed, Error, "rank commit failed");
  assertEquals(index.snapshotEntry(row.id)?.directory, "/ranked");

  const stale = index.upsertCatalog([{ ...row, directory: "/stale" }]);
  index.remove(row.id);
  ranked.add("/stale");
  pending.get("/stale")!.resolve(true);
  await stale;
  assertEquals(index.snapshotEntry(row.id), undefined);
});

test("native rank admission gates synchronous index reparenting", async function publishAfterRankAdmission() {
  const index = new IndexStore();
  const previous = session("tstv1-old-parent", { directory: "/known" });
  const next = session("tstv1-new-parent", { directory: "/known" });
  const child = session("tstv1-child", {
    directory: "/known",
    parentID: previous.id,
  });
  const moved = { ...child, directory: "/held", parentID: next.id };
  const ranked = new Set(["/known"]);
  const release = Promise.withResolvers<boolean>();
  const submitted: string[][] = [];
  index.bindDirectoryAdmission(() => ({
    current: () => true,
    committed: (directory) => ranked.has(directory),
    admit(directories) {
      submitted.push([...directories]);
      return release.promise;
    },
  }));
  index.batchAcknowledgedHistory({
    owner: () => "native",
    terminal: () => 0,
    write() {
      throw new Error("owned rows must not write session history");
    },
    apply() {},
  });
  const view = index.scoped({
    instanceID: "native",
    generation: 1,
    active: () => true,
    owns: () => true,
    allows: () => true,
    claim: () => true,
  });
  for (const row of [previous, next, child]) view.upsertMetadata(row);
  const handoff = new NativeResultHandoff(view, undefined, () => true);
  const publication = handoff.publish(moved, () => {
    assertEquals(view.upsertMetadata(moved), undefined);
  });
  assertEquals(submitted, [["/held"]]);
  assertEquals(view.getMetadata(child.id)?.parentID, previous.id);
  assertEquals(view.getMetadata(child.id)?.directory, child.directory);
  ranked.add("/held");
  release.resolve(true);
  assertEquals(await publication, true);
  assertEquals(view.getMetadata(child.id)?.parentID, next.id);
  assertEquals(view.getMetadata(child.id)?.directory, moved.directory);
  assertEquals(view.admitLive!(moved, () => true), true);
  assertEquals(submitted, [["/held"]]);
});
