// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import { OperationFailure, type RequestEvent } from "@otk/protocol";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import { StorageRequests } from "../../../core/requests/storage.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { tempDir, test } from "../../support/resources.ts";
import { cfg } from "../../support/config.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "startup.admission": { params: { value: string }; result: string };
  }
}

test("full background admission rejects 2,000 new intents without inspecting bodies or scanning retained receipts", async () => {
  for (const population of [0, 100_000]) {
    const db = new OtkDb(await tempDir("ad-"), [requestsMigrations], {
      busyms: 0,
    });
    const durable = new Requests(db), receipts = new StorageRequests(durable);
    let count = 0, sweep = 0, hash = 0, bodies = 0, parsed = 0;
    const counted = () => ++count;
    const swept = () => ++sweep;
    receipts.activeCount = counted;
    receipts.reads.activeCount = counted;
    durable.activeCount = counted;
    receipts.sweep = swept;
    const registry = new RpcRegistry({} as Harness, db);
    const held = Promise.withResolvers<string>();
    registry.register("startup.admission", {
      params: (p) => {
        parsed++;
        return { value: String(p.value) };
      },
      execution: readExecution(() => ({})),
      handler: () => held.promise,
    });
    const coordinator = new RequestCoordinator({
      registry,
      receipts,
      policy: { ...cfg().requests, maxpending: 1 },
      fingerprint: (canonical) => {
        hash++;
        return Promise.resolve(canonical);
      },
    });
    let answer: RequestEvent | undefined;
    const last = () => answer;
    const admitted = new Set<string>();
    const client = {
      send(event: RequestEvent) {
        answer = event;
        if (event.t === "request.accepted") admitted.add(event.ref.key);
      },
      lease: { id: "c", signal: new AbortController().signal, defer() {} },
    };
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: coordinator.window().id,
    };
    const request = (key: string, value: string) =>
      coordinator.accept("u", {
        t: "request",
        method: "startup.admission",
        ref: { ...ref, key },
        params: new Proxy({ value }, {
          ownKeys(target) {
            bodies++;
            return Reflect.ownKeys(target);
          },
        }),
      }, client);
    try {
      await coordinator.start();
      await request(ref.key, "held");
      assertEquals(hash, 1);
      assertEquals(parsed, 1);
      const initialBodies = bodies;
      const active = receipts.get({
        principal: "u",
        client_id: ref.clientID,
        intent_key: ref.key,
      });
      assert(active);
      for (let i = 0; i < population; i++) {
        receipts.reads.retain({
          ...active,
          intent_key: `old${i}`,
          state: "succeeded",
        });
      }
      for (let i = 0; i < 2000; i++) {
        await request(crypto.randomUUID(), "never needed");
        const event = last();
        assert(event?.t === "request.rejected");
        assertEquals(event.error.code, "request.capacity");
      }
      assertEquals({ count, sweep, hash, bodies, parsed }, {
        count: 0,
        sweep: 0,
        hash: 1,
        bodies: initialBodies,
        parsed: 1,
      });
      await request(ref.key, "held");
      assert(
        last()?.t === "request.progress" || last()?.t === "request.accepted",
      );
      await request(ref.key, "different");
      const conflict = last();
      assert(conflict?.t === "request.rejected");
      assertEquals(conflict.error.code, "request.conflict");
      held.resolve("done");
      await coordinator.idle();
      const next = crypto.randomUUID();
      await request(next, "next read");
      assert(admitted.has(next), JSON.stringify(last()));
    } finally {
      held.resolve("cleanup");
      await coordinator.stop();
      db.close();
    }
  }
});

test("replaying a selected read moves its count and retained bytes between lanes", async () => {
  for (const limit of [{ maxpending: 1 }, { maxpending: 8, inputbytes: 32 }]) {
    const db = new OtkDb(await tempDir("ad-lane-"), [requestsMigrations], {
      busyms: 0,
    });
    const registry = new RpcRegistry({} as Harness, db);
    registry.register("session.children", {
      params: (p) => ({ sessionID: String(p.sessionID).trim() }),
      execution: readExecution(({ sessionID }) => ({ sessionID })),
      handler: (_ctx, { sessionID }) => {
        if (sessionID === "selected") {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
        return {
          items: [],
          older: null,
          load: {
            id: "page",
            scope: {
              kind: "parent-children",
              directory: "/fixture",
              parentID: sessionID,
            },
            boundary: { kind: "page", limit: 1 },
            generation: "generation",
            revision: 1,
            state: "complete",
          },
        };
      },
    });
    const coordinator = new RequestCoordinator({
      registry,
      receipts: new StorageRequests(new Requests(db)),
      policy: { ...cfg().requests, ...limit },
    });
    let selected = "different";
    let answer: RequestEvent | undefined;
    const last = () => answer;
    const client = {
      send(event: RequestEvent) {
        if (event.t !== "request.progress") answer = event;
      },
      lease: {
        id: "c",
        signal: new AbortController().signal,
        defer() {},
        view: () => ({ epoch: 1, selected, crumbs: [], rows: [] }),
      },
    };
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: coordinator.window().id,
    };
    const request = (key: string, sessionID: string) =>
      coordinator.accept("u", {
        t: "request",
        method: "session.children",
        ref: { ...ref, key },
        params: { sessionID },
      }, client);
    try {
      await coordinator.start();
      await request(ref.key, " selected ");
      await coordinator.idle();
      await request(crypto.randomUUID(), "other");
      const full = last();
      assert(full?.t === "request.rejected");
      assertEquals(full.error.code, "request.capacity");

      selected = "selected";
      await request(ref.key, " selected ");
      const replay = last();
      assert(replay?.t === "request.accepted" && replay.replayed);
      await coordinator.idle();
      await request(crypto.randomUUID(), "other");
      assertEquals(last()?.t, "request.accepted");
      await coordinator.idle();

      selected = "different";
      await coordinator.accept("u", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, client);
      await coordinator.idle();
      await request(crypto.randomUUID(), "other");
      const migrated = last();
      assert(migrated?.t === "request.rejected");
      assertEquals(migrated.error.code, "request.capacity");
    } finally {
      await coordinator.stop();
      db.close();
    }
  }
});
