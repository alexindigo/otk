// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  FETCH_SLOTS,
  OperationFailure,
  type RequestEvent,
} from "@otk/protocol";
import type { AdmissionClass } from "../../../core/requests/admission.ts";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import { StorageRequests } from "../../../core/requests/storage.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { cfg } from "../../support/config.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "startup.admission": { params: { value: string }; result: string };
  }
}

test("2,000 reads wait in order with population-independent ingress and no receipt scans", async () => {
  let ingress: { hash: number; bodies: number; parsed: number } | undefined;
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
    const entered = Promise.withResolvers<void>();
    const calls: string[] = [];
    let running = 0, peak = 0;
    registry.register("startup.admission", {
      params: (p) => {
        parsed++;
        return { value: String(p.value) };
      },
      execution: readExecution(() => ({})),
      handler: async (_ctx, { value }) => {
        calls.push(value);
        peak = Math.max(peak, ++running);
        try {
          if (value === "held") {
            entered.resolve();
            return await held.promise;
          }
          return value;
        } finally {
          running--;
        }
      },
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
    const rejected: RequestEvent[] = [];
    const settled: [string, unknown][] = [];
    const client = {
      send(event: RequestEvent) {
        answer = event;
        if (event.t === "request.accepted") admitted.add(event.ref.key);
        if (event.t === "request.rejected") rejected.push(event);
        if (event.t === "request.result" && event.outcome.ok) {
          settled.push([event.ref.key, event.outcome.result]);
        }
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
      await bounded("first read holds the background permit", entered.promise);
      assertEquals(hash, 1);
      assertEquals(parsed, 1);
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
      const queued = Array.from({ length: 2000 }, (_, index) => ({
        key: crypto.randomUUID(),
        value: `queued-${index}`,
      }));
      for (const { key, value } of queued) await request(key, value);
      assertEquals(calls, ["held"]);
      assertEquals([...admitted], [ref.key]);
      assertEquals(rejected, []);
      assertEquals(settled, []);
      const counts = { hash, bodies, parsed };
      assertEquals(hash, queued.length + 1);
      assertEquals(parsed, queued.length + 1);
      assert(bodies >= queued.length + 1);
      if (ingress) assertEquals(counts, ingress);
      else ingress = counts;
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
      assertEquals(peak, FETCH_SLOTS.background);
      assertEquals(calls, ["held", ...queued.map(({ value }) => value)]);
      assertEquals([...admitted], [ref.key, ...queued.map(({ key }) => key)]);
      assertEquals(settled, [
        [ref.key, "done"],
        ...queued.map(({ key, value }): [string, string] => [key, value]),
      ]);
      assertEquals(rejected, [conflict]);
      const next = crypto.randomUUID();
      await request(next, "next read");
      await coordinator.idle();
      assert(admitted.has(next), JSON.stringify(last()));
      assertEquals({ count, sweep }, { count: 0, sweep: 0 });
    } finally {
      held.resolve("cleanup");
      await coordinator.stop();
      await db.close();
    }
  }
});

test("replaying and resuming a selected read moves the same intent between lanes", async () => {
  for (const limit of [{ maxpending: 1 }, { maxpending: 8, inputbytes: 32 }]) {
    const db = new OtkDb(await tempDir("ad-lane-"), [requestsMigrations], {
      busyms: 0,
    });
    const registry = new RpcRegistry({} as Harness, db);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const promoted = Promise.withResolvers<void>();
    const lanes: [string, AdmissionClass | undefined][] = [];
    registry.register("session.children", {
      params: (p) => ({ sessionID: String(p.sessionID).trim() }),
      execution: readExecution(({ sessionID }) => ({ sessionID })),
      handler: async (ctx, { sessionID }) => {
        lanes.push([sessionID, ctx.execution?.admission]);
        if (sessionID === "selected") {
          if (ctx.execution?.admission === "interactive") promoted.resolve();
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
        if (sessionID === "other") {
          entered.resolve();
          await held.promise;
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
    const events: RequestEvent[] = [];
    const client = {
      send(event: RequestEvent) {
        events.push(event);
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
      assertEquals(lanes, [["selected", "background"]]);
      const other = crypto.randomUUID();
      await request(other, "other");
      await bounded("another read holds background", entered.promise);

      selected = "selected";
      await request(ref.key, " selected ");
      const replay = last();
      assert(replay?.t === "request.accepted" && replay.replayed);
      assertEquals(replay.ref, ref);
      await bounded(
        "selected replay bypasses held background",
        promoted.promise,
      );
      assertEquals(lanes, [
        ["selected", "background"],
        ["other", "background"],
        ["selected", "interactive"],
      ]);
      held.resolve();
      await coordinator.idle();
      assert(
        events.some((event) =>
          event.ref.key === other && event.t === "request.result" &&
          event.outcome.ok
        ),
      );

      selected = "different";
      await coordinator.accept("u", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, client);
      await coordinator.idle();
      assertEquals(lanes.at(-1), ["selected", "background"]);
      assertEquals(lanes.length, 4);
      assertEquals(
        events.filter((event) =>
          event.t === "request.accepted" &&
          event.replayed
        ).map((event) => event.ref),
        [ref, ref],
      );
      assertEquals(
        events.filter((event) => event.t === "request.rejected"),
        [],
      );
    } finally {
      held.resolve();
      await coordinator.stop();
      await db.close();
    }
  }
});

for (const budget of ["active", "bytes"] as const) {
  test(`cross-tab reads settle after concurrent fingerprints without a shared ${budget} refusal`, async () => {
    const db = new OtkDb(await tempDir("ad-race-"), [requestsMigrations], {
      busyms: 0,
    });
    const receipts = new StorageRequests(new Requests(db));
    const registry = new RpcRegistry({} as Harness, db);
    const handler = Promise.withResolvers<string>();
    const ranLater = Promise.withResolvers<void>();
    const calls: string[] = [];
    let active = 0, peak = 0;
    registry.register("startup.admission", {
      params: (p) => ({ value: String(p.value) }),
      execution: readExecution(() => ({})),
      handler: async (_ctx, { value }) => {
        calls.push(value);
        peak = Math.max(peak, ++active);
        if (value === "later") ranLater.resolve();
        try {
          await handler.promise;
          return value;
        } finally {
          active--;
        }
      },
    });
    const hashing = Promise.withResolvers<void>();
    const hashes = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let entered = 0;
    const coordinator = new RequestCoordinator({
      registry,
      receipts,
      policy: {
        ...cfg().requests,
        maxpending: budget === "active" ? 1 : 2,
        inputbytes: budget === "bytes" ? 20 : 100,
      },
      async fingerprint(canonical) {
        const hash = hashes[entered++];
        if (entered === hashes.length) hashing.resolve();
        await hash.promise;
        return canonical;
      },
    });
    const events: RequestEvent[] = [];
    const recipient = (id: string) => ({
      send: (event: RequestEvent) => events.push(event),
      lease: { id, signal: new AbortController().signal, defer() {} },
    });
    const window = coordinator.window().id;
    const makeRef = () => ({
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window,
    });
    const submit = (ref: ReturnType<typeof makeRef>, value: string) =>
      coordinator.accept("u", {
        t: "request",
        method: "startup.admission",
        ref,
        params: { value },
      }, recipient(value));
    const first = makeRef(), second = makeRef();
    const pending: Promise<void>[] = [];
    try {
      await coordinator.start();
      const earlier = submit(first, "earlier"), later = submit(second, "later");
      pending.push(earlier, later);
      await bounded("both tab fingerprints started", hashing.promise);
      hashes[1].resolve();
      await later;
      await bounded("second tab runs while first hashes", ranLater.promise);
      const accepted = () =>
        events.filter((event) => event.t === "request.accepted")
          .map((event) => event.ref.key);
      assertEquals(accepted(), [second.key]);
      hashes[0].resolve();
      await earlier;
      assertEquals(accepted(), [second.key]);
      assertEquals(calls, ["later"]);
      handler.resolve("done");
      await coordinator.idle();
      assertEquals(accepted(), [second.key, first.key]);
      assertEquals(calls, ["later", "earlier"]);
      assertEquals(peak, FETCH_SLOTS.background);
      assertEquals(
        events.filter((event) => event.t === "request.rejected"),
        [],
      );
      assertEquals(
        events.flatMap((event) =>
          event.t === "request.result" && event.outcome.ok
            ? [[event.ref.key, event.outcome.result]]
            : []
        ),
        [[second.key, "later"], [first.key, "earlier"]],
      );
    } finally {
      hashes.forEach((hash) => hash.resolve());
      handler.resolve("done");
      await Promise.allSettled(pending);
      await coordinator.stop();
      await db.close();
    }
  });
}
