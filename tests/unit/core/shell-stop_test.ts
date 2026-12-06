// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  canonicalRequest,
  OperationFailure,
  type RequestEvent,
  requestFingerprint,
} from "@otk/protocol";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import {
  registerShell,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

const sessionID = "tstv1-shell-owner", shellID = "shell-target";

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
      assertEquals(calls, complete ? 0 : 1);
      assertEquals(record.dispatched_at === null, complete);
      assertEquals(record.state, "succeeded");
      const result = events.at(-1);
      assert(result?.t === "request.result" && result.outcome.ok);
      assertEquals(result.outcome.result, { state: "already-ended" });
    } finally {
      await coordinator.stop();
      db.close();
    }
  });
}

for (const recovery of ["absent", "partial", "legacy"] as const) {
  test(`shell stop recovers without another native effect (${recovery})`, async () => {
    const directory = await fixture();
    const db = new OtkDb(directory, [requestsMigrations], { busyms: 5000 });
    const receipts = new Requests(db);
    let calls = 0;
    const backend = stub({
      "shell.terminate": {
        terminate() {
          calls++;
          return Promise.reject(new Error("shell stop was replayed"));
        },
      },
    });
    const raw = {
      work: {
        keys: ["unrelated-shell"],
        items: [],
        fresh: true,
        shellsComplete: recovery !== "partial",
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
    const now = Date.now();
    const window = coordinator.window();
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
      const result = events.at(-1);
      assert(result?.t === "request.result", JSON.stringify(events));
      if (recovery === "absent") {
        assert(result.outcome.ok);
        assertEquals(result.outcome.result, { state: "already-ended" });
      } else {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.facts?.outcome, "unknown");
      }
    } finally {
      await coordinator.stop();
      db.close();
    }
  });
}
