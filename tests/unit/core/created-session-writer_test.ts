// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  ContentSession,
  RequestEvent,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@otk/protocol";
import {
  Finishes,
  type OtkDb,
  ProjectOrderStore,
  Projects,
  ProjectTemplates,
  requestReadProjections,
  type RequestRecord,
  Seen,
  Tasks,
} from "@otk/store";
import { projectCreatedSessionAcks } from "../../../core/features/created-session-commands.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { createdReceipt } from "../../../core/features/session-receipts.ts";
import { register as registerSessionActions } from "../../../core/features/session-actions.ts";
import { register as registerSessions } from "../../../core/features/sessions.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

test("created-session RPCs commit placement and activation from the fenced native checkpoint", async function createdSessionWriter() {
  const user = "alice";
  const directory = await tempDir("created-project-");
  const separate = await tempDir("created-other-");
  const order: string[] = [];
  const applied: { method: string; state: string | undefined }[] = [];
  const store = await openApplicationDurableStore({
    statePath: await tempDir("created-writer-"),
    busyms: 0,
    reads(queries) {
      const projects = new Projects(queries);
      // This fixture seeds identities via the worker before constructing Inbox.
      projects.materialize = () => {};
      return {
        db: {
          write() {
            throw new Error("Unexpected direct writer");
          },
        } as unknown as OtkDb,
        projects,
        tasks: new Tasks(queries),
        seen: new Seen(queries),
        templates: new ProjectTemplates(queries),
        order: new ProjectOrderStore(queries),
        finishes: new Finishes(queries),
        requests: requestReadProjections(queries),
      };
    },
    apply(publication) {
      const { value } = publication;
      if (value && typeof value === "object" && "createdChanges" in value) {
        applied.push({
          method: publication.name,
          state: store.read.requests.get(value.record)?.state,
        });
        order.push(publication.name);
        projectCreatedSessionAcks(
          store.read.tasks,
          store.read.seen,
          store.read.projects,
        )(publication);
      }
      return undefined;
    },
  });
  const repo = new DurableRequestRepository(store);
  let inbox: InboxFeature | undefined;
  let requests: RequestCoordinator | undefined;
  const deleteEntered = Promise.withResolvers<void>();
  const releaseDelete = Promise.withResolvers<void>();
  let count = 0;
  const session = (id: string, directory: string): ContentSession => ({
    id,
    directory,
    projectID: "native",
    title: id,
    time: { created: 1, updated: 2 },
    archived: false,
  });
  const witnesses = new Map<string, ContentSession>();
  try {
    await store.execute({
      name: "projectOrderAdmission",
      input: {
        user,
        directories: [directory, separate],
        revised: [],
        replay: false,
        evidence: { completeIdentity: [] },
      },
    });
    const index = new IndexStore();
    index.projectAuthority("current");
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
      store.read.requests,
    );
    const harness = stub({
      sessionActions: {
        async compact() {},
        async remove() {},
        rename(id) {
          return Promise.resolve(witnesses.get(id)!);
        },
        fork(id) {
          const value = session(
            `tstv1-created-${++count}`,
            witnesses.get(id)!.directory,
          );
          witnesses.set(value.id, value);
          return Promise.resolve(value);
        },
      },
    });
    harness.core.reserveSessionID = () => `tstv1-created-${count + 1}`;
    harness.core.createSession = (input) => {
      const value = {
        ...session(`tstv1-created-${++count}`, input.directory),
        parentID: input.parentID,
      };
      witnesses.set(value.id, value);
      return Promise.resolve(value);
    };
    harness.core.identities = (ids) =>
      Promise.resolve(ids.flatMap((id) => {
        const value = witnesses.get(id);
        return value
          ? [{ id, directory: value.directory, parentID: value.parentID }]
          : [];
      }));
    const rpc = new RpcRegistry(harness, undefined);
    feature.register(rpc);
    registerSessions(rpc, harness, () => {
      throw new Error("Unexpected direct activation");
    });
    registerSessionActions(
      rpc,
      harness,
      undefined,
      feature.taskCreation.prepareFork,
      async function onDelete() {
        deleteEntered.resolve();
        await releaseDelete.promise;
      },
    );
    const coordinator = () =>
      new RequestCoordinator({
        registry: rpc,
        receipts: new DurableStorageRequests(repo),
        policy: cfg().requests,
      });
    const clientID = crypto.randomUUID();
    let current = requests = coordinator();
    await current.start();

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
      const result = Promise.withResolvers<
        RequestEvent & { t: "request.result" }
      >();
      const key = { principal: user, client_id: clientID, intent_key: ref.key };
      await current.accept(user, { t: "request", ref, method, params }, {
        send(event) {
          if (event.t === "request.result") {
            order.push("result");
            result.resolve(event);
          }
        },
        lease: {
          id: "created-scope",
          signal: new AbortController().signal,
          defer() {},
        },
      });
      return { key, result: result.promise };
    };

    const complete = async function complete<M extends RpcMethod>(
      method: M,
      params: RpcParams<M>,
    ) {
      const { key, result } = await submit(method, params);
      const event = await bounded(method, result);
      assert(event.outcome.ok, JSON.stringify(event));
      assertEquals(repo.get(key)?.seq, event.seq);
      assertEquals(order.slice(-2), [method, "result"]);
      return {
        value: event.outcome.result as RpcResult<M>,
        projection: event.outcome.taskProjection,
      };
    };

    const created = (await complete("session.create", { directory })).value;
    assertEquals(store.read.tasks.list(), []);
    assertEquals(store.read.projects.get(user, directory).inactive, false);
    const placed = await complete("tasks.createSession", {
      directory,
      name: "Task",
    });
    assertEquals(store.read.tasks.get(placed.value.task.id).sessions, [
      placed.value.session.id,
    ]);
    assertEquals(store.read.seen.openedAmong(user, [placed.value.session.id]), [
      placed.value.session.id,
    ]);
    assert(placed.projection);
    const fork =
      (await complete("session.fork", { sessionID: placed.value.session.id }))
        .value;
    assertEquals(store.read.tasks.get(placed.value.task.id).sessions, [
      placed.value.session.id,
      fork.id,
    ]);
    assertEquals(store.read.seen.openedAmong(user, [fork.id]), [fork.id]);
    const project =
      (await complete("projects.add", { directory: separate })).value;
    assertEquals(store.read.projects.get(user, separate).added, true);
    assert(store.read.tasks.owner(project.sessionID));
    assertEquals(store.read.seen.openedAmong(user, [project.sessionID]), [
      project.sessionID,
    ]);
    assertEquals(applied.map(({ state }) => state), Array(4).fill("succeeded"));
    assertEquals(count, 4);

    const deleting = await submit("session.delete", { sessionID: created.id });
    await bounded("owned delete enters", deleteEntered.promise);
    assertEquals(repo.get(deleting.key)?.receipt_kind, null);
    releaseDelete.resolve();
    assert((await bounded("owned delete settles", deleting.result)).outcome.ok);

    await current.stop();
    const now = Date.now();
    const { id: window, expires_at } = await repo.window(now, 60_000);
    const pending: RequestRecord = {
      ...repo.get(deleting.key)!,
      method: "projects.add",
      window_id: window,
      intent_key: crypto.randomUUID(),
      scope_session: null,
      scope_resource: null,
      scope_directory: separate,
      accepted_at: now,
      updated_at: now,
      retention_until: expires_at,
      state: "queued",
      seq: 1,
      owner_run: null,
      dispatched_at: null,
      receipt_kind: null,
      receipt_json: null,
    };
    await repo.admit(pending);
    const recovered = session("tstv1-recovered", separate);
    const checkpoint = await repo.transition(pending, 1, {
      state: "running",
      dispatched_at: now,
      owner_run: "prior-run",
      receipt_kind: createdReceipt.kind,
      receipt_json: JSON.stringify(createdReceipt.encode(recovered).value),
    });
    const terminal = await repo.transition(checkpoint, checkpoint.seq, {
      state: "succeeded",
    });
    const before = applied.length;
    // The terminal transition rejects after the effect body: none of the task,
    // Seen, or projection changes from that rolled-back write can escape.
    await assertRejects(
      () =>
        repo.complete(
          { name: "projects.add", input: {} },
          terminal,
          terminal.seq,
        ),
      Error,
      "Request already settled",
    );
    assertEquals(applied.length, before);
    assertEquals(store.read.tasks.owner(recovered.id), undefined);
    assertEquals(store.read.seen.openedAmong(user, [recovered.id]), []);

    const retry = { ...pending, intent_key: crypto.randomUUID() };
    await repo.admit(retry);
    await repo.transition(retry, 1, {
      state: "running",
      dispatched_at: now,
      owner_run: "prior-run",
      receipt_kind: checkpoint.receipt_kind,
      receipt_json: checkpoint.receipt_json,
    });
    current = requests = coordinator();
    await current.start();
    await current.idle();
    assertEquals(repo.get(retry)?.receipt_kind, "project-session");
    assert(store.read.tasks.owner(recovered.id));
    assertEquals(store.read.seen.openedAmong(user, [recovered.id]), [
      recovered.id,
    ]);
    assertEquals(count, 4);
  } finally {
    releaseDelete.resolve();
    await requests?.stop();
    await inbox?.close();
    await store.close();
  }
});
