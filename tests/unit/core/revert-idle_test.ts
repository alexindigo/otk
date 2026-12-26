// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  type ContentSession,
  OperationFailure,
  type RequestEvent,
} from "@otk/protocol";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import {
  registerRevert,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import {
  isSessionBusyFailure,
  retryBoundaryOnBusy,
} from "../../../core/features/revert.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

test("isSessionBusyFailure and retryBoundaryOnBusy handle busy wait, abort and immediate non-busy errors", async () => {
  const busy = new OperationFailure(
    "rejected",
    "session.busy",
    new Error("409"),
  );
  const rejected = new OperationFailure(
    "rejected",
    "native.rejected",
    new Error("404"),
  );
  const unknown = new OperationFailure(
    "unknown",
    "native.unknown",
    new Error("lost"),
  );
  assertEquals(isSessionBusyFailure(busy), true);
  assertEquals(isSessionBusyFailure(rejected), false);
  assertEquals(isSessionBusyFailure(unknown), false);

  let attempts = 0, waits = 0;
  const idle = Promise.withResolvers<void>();
  const enteredWait = Promise.withResolvers<void>();
  const retried = retryBoundaryOnBusy(
    () => {
      attempts++;
      return attempts === 1 ? Promise.reject(busy) : Promise.resolve("ok");
    },
    async () => {
      waits++;
      enteredWait.resolve();
      await idle.promise;
    },
  );
  await enteredWait.promise;
  assertEquals([attempts, waits], [1, 1]);
  idle.resolve();
  assertEquals(await retried, "ok");
  assertEquals([attempts, waits], [2, 1]);

  let nonBusyAttempts = 0, nonBusyWaits = 0;
  await assertRejects(
    () =>
      retryBoundaryOnBusy(
        () => {
          nonBusyAttempts++;
          return Promise.reject(rejected);
        },
        () => {
          nonBusyWaits++;
          return Promise.resolve();
        },
      ),
    OperationFailure,
  );
  assertEquals([nonBusyAttempts, nonBusyWaits], [1, 0]);
});

for (const scenario of ["join", "teardown", "rejected", "unknown"] as const) {
  test(`revert coordinator ${scenario}: busy wait keeps pending state, joins duplicate intent, and aborts cleanly`, async () => {
    const root = await fixture();
    const db = new OtkDb(root, [requestsMigrations], { busyms: 5000 });
    const receipts = new Requests(db);
    const base: ContentSession = {
      id: "tstv1-root",
      title: "Root",
      directory: root,
      projectID: "p",
      archived: false,
      time: { created: 1, updated: 2 },
    };
    const waiting = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    const order: string[] = [];
    const harness: Harness = {
      core: {
        kind: "external",
        version: "1",
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        subscriptions() {},
        getSession: () => Promise.resolve(base),
        identities: (ids) =>
          Promise.resolve(
            ids.includes(base.id)
              ? [{ id: base.id, directory: base.directory }]
              : [],
          ),
        listChildren: () => Promise.resolve([]),
        listSessions: () =>
          Promise.resolve({ items: [], older: null, generation: "test" }),
        listMessages: () =>
          Promise.reject(new Error("Unexpected message page")),
        createSession: () => Promise.reject(new Error("Unexpected create")),
      },
      capabilities: {
        revert: {
          waitIdle(_id, signal) {
            order.push("waitIdle");
            waiting.resolve();
            return new Promise<void>((resolve, reject) => {
              const abort = () =>
                reject(
                  signal?.reason ?? new DOMException("aborted", "AbortError"),
                );
              if (signal?.aborted) return abort();
              signal?.addEventListener("abort", abort, { once: true });
              void idle.promise.then(() => {
                signal?.removeEventListener("abort", abort);
                resolve();
              });
            });
          },
          async revert(id, messageID, operation) {
            assertEquals([id, messageID], [base.id, "boundary"]);
            await operation?.beforeEffect();
            order.push("POST");
            if (scenario === "rejected") {
              throw new OperationFailure(
                "rejected",
                "native.rejected",
                new Error("HTTP 404 message missing"),
              );
            }
            if (scenario === "unknown") {
              throw new OperationFailure(
                "unknown",
                "native.unknown",
                new Error("lost stage acknowledgement"),
              );
            }
            if (order.filter((e) => e === "POST").length === 1) {
              throw new OperationFailure(
                "rejected",
                "session.busy",
                new Error("HTTP 409 Session is busy"),
              );
            }
            return {
              ...base,
              revert: {
                boundaryID: messageID,
                messageIDs: [messageID],
                files: [],
              },
            };
          },
        },
      },
    };
    const registry = new RpcRegistry(harness, db);
    registerRevert(registry, harness);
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
    const recipient = (id: string) => ({
      send: (event: RequestEvent) => events.push(event),
      lease: { id, signal: new AbortController().signal, defer() {} },
    });
    const submit = {
      t: "request" as const,
      ref,
      method: "session.revert",
      params: { sessionID: base.id, messageID: "boundary" },
    };
    try {
      await coordinator.accept("local", submit, recipient("first"));
      if (scenario === "join" || scenario === "teardown") await waiting.promise;
      if (scenario === "join") {
        // Duplicate submission of the same durable intent joins the pending one.
        await coordinator.accept("local", {
          ...submit,
          ref: { ...ref, id: crypto.randomUUID() },
        }, recipient("duplicate"));
        order.push("idle");
        idle.resolve();
      } else if (scenario === "teardown") {
        await coordinator.stop();
      }
      await coordinator.idle();
      const results = events.flatMap((event) =>
        event.t === "request.result" && event.ref.key === ref.key
          ? [event.outcome]
          : []
      );
      assertEquals(
        order,
        scenario === "join"
          ? ["POST", "waitIdle", "idle", "POST"]
          : scenario === "teardown"
          ? ["POST", "waitIdle"]
          : ["POST"],
      );
      assertEquals(
        results.map((result) => result.ok ? "ok" : result.error.code),
        scenario === "join"
          ? ["ok", "ok"]
          : scenario === "rejected"
          ? ["native.rejected"]
          : [],
      );
    } finally {
      idle.resolve();
      await coordinator.stop();
      await db.close();
    }
  });
}
