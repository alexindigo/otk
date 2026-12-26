// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  canonicalRequest,
  entityKey,
  type IndexMetadata,
  OperationFailure,
  type RequestEvent,
  requestFingerprint,
} from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  registerShell,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";

const sessionID = "tstv1-shell-owner", shellID = "shell-target";

for (const dropped of [false, true]) {
  test(`last-shell stop publishes no work through reconnect and OTK restart (dropped response: ${dropped})`, async () => {
    const directory = await fixture();
    const migrations = [
      requestsMigrations,
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
    ];
    const active: IndexMetadata = {
      id: sessionID,
      directory,
      projectID: "test",
      title: "Shell owner",
      timeCreated: 1,
      timeUpdated: 1,
      status: "idle",
      archived: false,
      activityAuthority: "current",
      activity: {
        work: {
          keys: [shellID],
          fresh: true,
          shellsComplete: true,
          items: [{
            id: shellID,
            kind: "shell",
            title: "Shell",
            label: "Shell",
            startedAt: 1,
          }],
        },
      },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
    const ended: IndexMetadata = {
      ...active,
      activity: {
        work: {
          keys: [],
          fresh: true,
          shellsComplete: true,
          terminalShells: [shellID],
        },
      },
    };
    let native = active, calls = 0;
    let publish = () => {};
    const backend = stub({
      "shell.terminate": {
        terminate() {
          calls++;
          native = ended;
          publish();
          return Promise.reject(
            new Error("response dropped after native stop"),
          );
        },
      },
    });
    function otk() {
      const db = new OtkDb(directory, migrations, { busyms: 5000 });
      const receipts = new Requests(db);
      const index = new IndexStore();
      index.reset([native]);
      publish = () => index.upsertMetadata(native);
      const inbox = new InboxFeature(
        {
          projects: new Projects(db),
          tasks: new Tasks(db),
          seen: new Seen(db),
          finishes: new Finishes(db),
          templates: new ProjectTemplates(db),
        },
        index,
        "local",
        () => Promise.resolve([]),
      );
      const rpc = new RpcRegistry(
        backend,
        db,
        undefined,
        (id) => index.getMetadata(id),
      );
      registerShell(rpc, backend);
      const coordinator = new RequestCoordinator({
        registry: rpc,
        receipts,
        policy: cfg().requests,
      });
      inbox.operationAttention(
        (target) => coordinator.operation("local", target),
        () => coordinator.operationTargets("local"),
        (changed) =>
          coordinator.listenOperations((_principal, target) => changed(target)),
      );
      return {
        coordinator,
        entity: () => inbox.get().entities?.[entityKey("session", sessionID)],
        async close() {
          inbox.close();
          await coordinator.stop();
          await db.close();
        },
      };
    }
    let server = otk();
    await server.coordinator.start();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: server.coordinator.window().id,
    };
    const socket = (id: string, send: (event: RequestEvent) => void) => ({
      send,
      lease: { id, signal: new AbortController().signal, defer() {} },
    });
    async function resume(id: string) {
      const events: RequestEvent[] = [];
      await server.coordinator.accept("local", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, socket(id, (event) => events.push(event)));
      await server.coordinator.idle();
      const result = events.at(-1);
      assert(
        result?.t === "request.result" && result.outcome.ok,
        JSON.stringify(events),
      );
      assertEquals(result.outcome.result, { state: "already-ended" });
      assertEquals(server.entity()?.evidence?.work, false);
      assertEquals(server.entity()?.runStartedAt, undefined);
      assertEquals(calls, dropped ? 1 : 0);
    }
    try {
      assertEquals(server.entity()?.evidence?.workIDs, [shellID]);
      const phases: string[] = [];
      let queued:
        | { feedback: string | undefined; work: boolean | undefined }
        | undefined;
      await server.coordinator.accept(
        "local",
        {
          t: "request",
          ref,
          method: "shell.terminate",
          params: { sessionID, shellID },
        },
        socket("initial", (event) => {
          if (event.t !== "request.progress") return;
          phases.push(event.progress.code);
          if (!dropped && event.progress.code === "queued") {
            native = ended;
            publish();
            queued = {
              feedback: server.coordinator.operation("local", {
                kind: "session",
                id: sessionID,
              }),
              work: server.entity()?.evidence?.work,
            };
          }
        }),
      );
      await server.coordinator.idle();
      assert(phases.includes("queued"), JSON.stringify(phases));
      if (dropped) {
        assert(phases.includes("checking-outcome"), JSON.stringify(phases));
        assertEquals(server.entity()?.evidence?.work, false);
      } else assertEquals(queued, { feedback: "working", work: false });
      await resume("reconnect");
      await server.close();
      server = otk();
      await server.coordinator.start();
      await resume("after-restart");
    } finally {
      await server.close();
    }
  });
}

for (const complete of [true, false]) {
  test(`shell stop settles an already-ended target (complete roster: ${complete})`, async () => {
    const directory = await fixture();
    const db = new OtkDb(directory, [requestsMigrations], { busyms: 5000 });
    const receipts = new Requests(db);
    let calls = 0;
    const backend = stub({
      "shell.terminate": {
        terminate(_sessionID, _shellID, operation) {
          calls++;
          assert(operation);
          assert(
            receipts.get({
              principal: "local",
              client_id: operation.key.clientID,
              intent_key: operation.key.key,
            })?.dispatched_at != null,
            "the core fences before calling the adapter",
          );
          return Promise.reject(
            new OperationFailure("rejected", "shell-not-running", undefined),
          );
        },
      },
    });
    const raw = {
      work: { keys: [], items: [], fresh: true, shellsComplete: complete },
    };
    const rpc = new RpcRegistry(backend, db, undefined, () => ({
      id: sessionID,
      directory,
      projectID: "test",
      title: "Shell owner",
      timeCreated: 1,
      timeUpdated: 1,
      status: "idle",
      archived: false,
      activityAuthority: "current",
      activity: raw,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    }));
    registerShell(rpc, backend);
    const coordinator = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    await coordinator.start();
    try {
      const ref = {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      const events: RequestEvent[] = [];
      await coordinator.accept("local", {
        t: "request",
        ref,
        method: "shell.terminate",
        params: { sessionID, shellID },
      }, {
        send: (event) => events.push(event),
        lease: {
          id: "socket",
          signal: new AbortController().signal,
          defer() {},
        },
      });
      await coordinator.idle();
      const record = receipts.get({
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      })!;
      assertEquals(calls, 1);
      assert(record.dispatched_at != null);
      assertEquals(record.state, "succeeded");
      const result = events.at(-1);
      assert(result?.t === "request.result" && result.outcome.ok);
      assertEquals(result.outcome.result, { state: "already-ended" });
    } finally {
      await coordinator.stop();
      await db.close();
    }
  });
}

for (
  const recovery of [
    "absent",
    "present",
    "unavailable",
    "endpoint",
    "partial",
    "legacy",
  ] as const
) {
  test(`shell stop recovers without another native effect (${recovery})`, async () => {
    const directory = await fixture();
    const db = new OtkDb(directory, [requestsMigrations], { busyms: 5000 });
    const receipts = new Requests(db);
    let calls = 0, lookups = 0;
    const backend = stub({
      "shell.terminate": {
        terminate() {
          calls++;
          return Promise.reject(new Error("shell stop was replayed"));
        },
        lookupOwner(id, key, signal) {
          lookups++;
          assertEquals([id, key], [sessionID, shellID]);
          assert(signal && !signal.aborted);
          if (recovery === "unavailable") {
            return Promise.reject(
              new OperationFailure(
                "unavailable",
                "native.unavailable",
                undefined,
              ),
            );
          }
          if (recovery === "absent" || recovery === "present") {
            return Promise.resolve(recovery);
          }
          return Promise.resolve("ambiguous");
        },
      },
    });
    const raw = {
      work: {
        keys: ["unrelated-shell"],
        items: [],
        fresh: true,
        shellsComplete: recovery !== "partial" && recovery !== "endpoint",
        terminalShells: recovery === "endpoint" ? [shellID] : [],
      },
    };
    const rpc = new RpcRegistry(backend, db, undefined, () => ({
      id: sessionID,
      directory,
      projectID: "test",
      title: "Shell owner",
      timeCreated: 1,
      timeUpdated: 1,
      status: "busy",
      archived: false,
      activityAuthority: "current",
      activity: raw,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    }));
    registerShell(rpc, backend);
    const coordinator = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    const window = coordinator.window();
    // The admission timestamp must not predate its window.
    const now = Date.now();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: window.id,
    };
    const key = {
      principal: "local",
      client_id: ref.clientID,
      intent_key: ref.key,
    };
    const params = { sessionID, shellID };
    const { record } = receipts.admit({
      ...key,
      window_id: window.id,
      method: "shell.terminate",
      fingerprint: await requestFingerprint(canonicalRequest(params)),
      origin: null,
      execution: "native",
      state: "queued",
      seq: 1,
      accepted_at: now,
      updated_at: now,
      retention_until: window.expiresAt + 60_000,
      dispatched_at: null,
      owner_run: null,
      scope_instance: null,
      scope_session: sessionID,
      scope_directory: null,
      scope_resource: recovery === "legacy" ? null : shellID,
      progress_code: "queued",
      progress_completed: null,
      progress_total: null,
      receipt_kind: null,
      receipt_json: null,
      error_code: null,
      error_retry: null,
      error_field: null,
      diagnostic_id: null,
      error_facts: null,
    });
    if (recovery !== "legacy") {
      receipts.transition(record, record.seq, {
        state: "reconciling",
        dispatched_at: now,
        progress_code: "checking-outcome",
      });
    }
    try {
      await coordinator.start();
      await coordinator.idle();
      const events: RequestEvent[] = [];
      await coordinator.accept("local", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, {
        send: (event) => events.push(event),
        lease: {
          id: "fresh-socket",
          signal: new AbortController().signal,
          defer() {},
        },
      });
      await coordinator.idle();
      assertEquals(calls, 0);
      assertEquals(
        lookups,
        recovery === "legacy" || recovery === "endpoint" ? 0 : 1,
      );
      const result = events.at(-1);
      assert(result?.t === "request.result", JSON.stringify(events));
      if (recovery === "absent" || recovery === "endpoint") {
        assert(result.outcome.ok);
        assertEquals(result.outcome.result, { state: "already-ended" });
      } else {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.code, "native.unknown");
        assertEquals(result.outcome.error.facts?.outcome, "unknown");
      }
    } finally {
      await coordinator.stop();
      await db.close();
    }
  });
}
