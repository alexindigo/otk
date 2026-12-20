// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { RequestFailure, Rpc } from "@otk/client";
import type {
  IntentIdentity,
  SessionListInput,
  SessionListPage,
} from "@otk/protocol";
import { createSessionLists } from "../session-lists.ts";

Deno.test("session ancestry failure retains visible rows and retries the failed parent", async () => {
  const rpc = new Rpc(() => {});
  const reads: unknown[] = [];
  const input = { directory: "/project", limit: 12 };
  let refused = true;
  rpc.call = (method, params, options) => {
    reads.push([method, params]);
    if (method === "session.get") {
      return (refused
        ? Promise.reject(new Error("parent refused"))
        : Promise.resolve({
          id: "parent",
          directory: "/project",
          title: "Parent",
          time: { created: 1 },
        })) as never;
    }
    return Promise.resolve({
      items: [{ id: "child", directory: "/project", parentID: "parent" }],
      older: null,
      load: {
        id: (options as { intent: IntentIdentity }).intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 12 },
        generation: "fixture",
        revision: 1,
        state: "complete",
      },
    }) as never;
  };
  const owner = createSessionLists(rpc, () => 1);
  try {
    const list = owner.get(input);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const failure = list.readout;
    assert(failure.tag === "failed" && failure.cause.action);
    assertEquals(failure.value?.map((item) => item.id), ["child"]);
    refused = false;
    await failure.cause.action.run();
    assertEquals(
      reads.slice(1),
      Array.from({ length: 2 }, () => ["session.get", { sessionID: "parent" }]),
    );
    assertEquals(list.readout.tag, "ready");
    assertEquals(list.structures.map((item) => item.id), ["child", "parent"]);
  } finally {
    owner.stop();
  }
});

Deno.test("incomplete provider-auth pages preserve inventory and wait for complete recovery", async () => {
  const rpc = new Rpc(() => {});
  const input = { directory: "/otk" };
  const reads: {
    directory: string;
    intent: IntentIdentity;
    resolve(page: SessionListPage): void;
  }[] = [];
  rpc.call = (_method, input, options) =>
    new Promise((resolve) => {
      reads.push({
        directory: (input as SessionListInput).directory,
        intent: (options as { intent: IntentIdentity }).intent,
        resolve: resolve as never,
      });
    }) as never;
  const saved: string[][] = [];
  const owner = createSessionLists(rpc, () => 1, undefined, {
    cached: () => undefined,
    save: (_directory, items) => saved.push(items.map(({ id }) => id)),
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function finish(
    at: number,
    id?: string,
    incomplete?: SessionListPage["incomplete"],
    state: SessionListPage["load"]["state"] = "complete",
  ) {
    const { directory, intent, resolve } = reads[at];
    resolve({
      items: id ? [{ id, directory, title: id, timeCreated: 1 }] : [],
      older: null,
      incomplete,
      load: {
        id: intent.key,
        scope: { kind: "project-sessions", directory },
        boundary: { kind: "page", limit: 20 },
        generation: incomplete ?? "source",
        revision: 1,
        state,
      },
    });
    await tick();
  }
  try {
    const list = owner.get(input);
    await finish(0, "prior");
    assert(owner.confirmed(list));
    const prior = list.items;

    owner.refresh();
    await finish(1, undefined, "provider-auth");
    assertStrictEquals(list.items, prior);
    assertStrictEquals(list.structures, prior);
    assert(!owner.confirmed(list));
    const failure = list.readout;
    assert(failure.tag === "failed");
    assertStrictEquals(failure.value, prior);
    assertEquals(failure.cause.failure?.value.code, "provider-auth");
    assertEquals(failure.cause.failure?.value.retry, "none");
    assertEquals(saved, [["prior"]]);

    owner.receive({ t: "sessions.changed", directory: input.directory });
    owner.refresh(false);
    await tick();
    assertEquals(reads.length, 2);

    owner.clearAuthBlock();
    assertStrictEquals(list.readout, failure);
    await finish(2, "retained", undefined, "loading");
    assertStrictEquals(list.readout, failure);
    assertStrictEquals(list.items, prior);
    assert(!owner.confirmed(list));

    owner.refresh(false);
    assertEquals(reads.length, 4);
    owner.activate({ directory: "/elsewhere" });
    assertStrictEquals(owner.get(input), list);
    await finish(3, "obsolete");
    assertStrictEquals(list.readout, failure);
    await finish(4, "recovered");
    assert(owner.confirmed(list));
    assertEquals(list.items.map(({ id }) => id), ["recovered"]);

    const cold = owner.get({ directory: "/other" });
    await finish(5, undefined, "provider-auth");
    assert(!cold.covered);
    assertEquals(cold.readout.tag, "failed");
    assertEquals(saved, [["prior"], ["recovered"]]);
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("@sessions paging demand follows projected order, not native activity order", async () => {
  const rpc = new Rpc(() => {});
  const reads: {
    input: SessionListInput;
    intent: IntentIdentity;
    resolve(page: SessionListPage): void;
  }[] = [];
  rpc.call = (_method, input, options) =>
    new Promise((resolve) => {
      reads.push({
        input: input as SessionListInput,
        intent: (options as { intent: IntentIdentity }).intent,
        resolve: resolve as never,
      });
    }) as never;
  const owner = createSessionLists(rpc, () => 1);
  const input = { directory: "/project", limit: 12 };
  const ordered = Array.from({ length: 12 }, (_, i) => `session-${i}`);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  // The projection is borrowed at advancement, including request settlement.
  const viewport = owner.viewport;
  try {
    const list = owner.get(input);
    const order = () =>
      list.items.toSorted((a, b) => a.timeCreated! - b.timeCreated!).map((
        item,
      ) => item.id);
    reads[0].resolve({
      items: [...ordered].reverse().map((id, i) => ({
        id,
        title: id,
        directory: input.directory,
        timeCreated: 12 - i,
      })),
      older: "next-native-page",
      load: {
        id: reads[0].intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 12 },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
    await tick();
    viewport(list, [ordered[0]], order);
    assertEquals(
      reads.length,
      1,
      "native tail at the projected start is not end demand",
    );
    viewport(list, [ordered.at(-1)!], order);
    assertEquals(
      reads.length,
      2,
      "projected end acquires the next opaque native page",
    );
    assertEquals(reads[1].input.before, "next-native-page");
    viewport(list, [ordered.at(-1)!], order);
    assertEquals(reads.length, 2, "one owner joins repeated range demand");
    reads[1].resolve({
      items: Array.from({ length: 12 }, (_, i) => ({
        id: `session-${23 - i}`,
        title: `session-${23 - i}`,
        directory: input.directory,
        timeCreated: 24 - i,
      })),
      older: "third-native-page",
      load: {
        id: reads[1].intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 12, before: "next-native-page" },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
    await tick();
    assertEquals(
      reads.length,
      2,
      "settlement borrows the extended projection, not the old frontier",
    );
    viewport(list, ["session-23"], order);
    assertEquals(reads.length, 3);
    assertEquals(reads[2].input.before, "third-native-page");
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("@load @sessions list demand fences replacement/reconnect chunks, retains last-good rows and appends only its requested boundary", async () => {
  const rpc = new Rpc(() => {}),
    reads: {
      input: SessionListInput;
      intent: IntentIdentity;
      signal: AbortSignal;
      resolve(page: SessionListPage): void;
    }[] = [];
  rpc.call = (_method, input, options) =>
    new Promise((resolve) => {
      const value = options as { intent: IntentIdentity; signal: AbortSignal };
      reads.push({
        input: input as SessionListInput,
        ...value,
        resolve: resolve as never,
      });
    }) as never;
  let epoch = 1;
  const owner = createSessionLists(rpc, () => epoch);
  const input = { directory: "/project" };
  const page = (
    at: number,
    id: string,
    generation = "source",
  ): SessionListPage => ({
    items: [{ id, title: id, directory: input.directory, timeCreated: 1 }],
    older: "older",
    load: {
      id: reads[at].intent.key,
      scope: {
        kind: "project-sessions",
        directory: input.directory,
        query: reads[at].input.query,
      },
      boundary: { kind: "page", limit: 20, before: reads[at].input.before },
      generation,
      revision: 2,
      state: "complete",
    },
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = owner.get(input);
    owner.viewport(list, ["first"], () => list.items.map((item) => item.id));
    reads[0].resolve(page(0, "first"));
    await tick();
    assertEquals(list.items.map((item) => item.id), ["first"]);
    owner.more(list);
    assertEquals(reads[1].input.before, "older");
    assertEquals(
      reads.length,
      2,
      "range acceptance before request settlement still acquires the reserve",
    );
    owner.viewport(list, [], () => list.items.map((item) => item.id));
    reads[1].resolve(page(1, "second"));
    await tick();
    assertEquals(list.items.map((item) => item.id), ["first", "second"]);
    owner.activate({ ...input, query: "needle" });
    const query = owner.get({ ...input, query: "needle" });
    assertEquals(
      query.items.map((item) => item.id),
      ["first", "second"],
      "last-good data remains during replacement",
    );
    owner.receive({
      t: "load.chunk",
      request: reads[1].intent,
      epoch: 1,
      load: { ...page(1, "stale").load, revision: 99 },
      data: {
        kind: "session-list",
        items: page(1, "stale").items,
        older: null,
        offset: 0,
      },
    });
    assertEquals(query.items.map((item) => item.id), ["first", "second"]);
    epoch++;
    owner.refresh();
    assertEquals(reads[2].signal.aborted, true);
    reads[2].resolve(page(2, "retired", "old-source"));
    reads[3].resolve(page(3, "needle", "new-source"));
    await tick();
    assertEquals(query.items.map((item) => item.id), ["needle"]);
    assertEquals(query.loading, false);
    assertEquals(reads.length, 4, "reconnect reissues only the current query");
    assertEquals(reads[3].input.query, "needle");
    owner.receive({ t: "sessions.changed", directory: input.directory });
    owner.receive({ t: "sessions.changed", directory: input.directory });
    await tick();
    assertEquals(
      reads.length,
      5,
      "live changes coalesce one bounded replacement for the demanded list",
    );
    reads[4].resolve(page(4, "newly-created", "new-source"));
    await tick();
    assertEquals(query.items.map((item) => item.id), ["newly-created"]);
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("@sessions page replacement preserves the acquired window and retained tombstones until its source boundary settles", async () => {
  const rpc = new Rpc(() => {});
  const reads: {
    input: SessionListInput;
    intent: IntentIdentity;
    resolve(page: SessionListPage): void;
  }[] = [];
  rpc.call = (_method, input, options) =>
    new Promise((resolve) => {
      reads.push({
        input: input as SessionListInput,
        intent: (options as { intent: IntentIdentity }).intent,
        resolve: resolve as never,
      });
    }) as never;
  const owner = createSessionLists(rpc, () => 1);
  const input = { directory: "/project", limit: 2 };
  const item = (id: string) => ({
    id,
    title: id,
    directory: input.directory,
    timeCreated: 1,
  });
  const reply = (at: number, ids: string[], older: string | null) =>
    reads[at].resolve({
      items: ids.map(item),
      older,
      load: {
        id: reads[at].intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 2, before: reads[at].input.before },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = owner.get(input);
    reply(0, ["a", "b"], "first");
    await tick();
    owner.more(list);
    reply(1, ["c", "deleted"], null);
    await tick();
    const acquired = list.items;
    const required = [{ ...item("deleted"), retained: true }];
    const structures = owner.structures(list, required);
    assertStrictEquals(owner.structures(list, required), structures);
    owner.receive({ t: "sessions.changed", directory: input.directory });
    await tick();
    reply(2, ["a", "b"], "replacement");
    await tick();
    assertEquals(
      list.items,
      acquired,
      "a refreshed first page cannot collapse a previously acquired window",
    );
    assertEquals(list.loading, true);
    assertEquals(reads[3].input.before, "replacement");
    reply(3, ["c"], null);
    await tick();
    assertEquals(list.items.map((entry) => entry.id), ["a", "b", "c"]);
    assertEquals(
      owner.structures(list, required) === structures,
      false,
      "a replaced page invalidates the structural projection even with unchanged context",
    );
    assertEquals(owner.structures(list, []).map((entry) => entry.id), [
      "a",
      "b",
      "c",
      "deleted",
    ]);
    assertEquals(
      owner.structures(list, [item("working-outside-page")]).map((entry) =>
        entry.id
      ),
      ["a", "b", "c", "deleted", "working-outside-page"],
    );
    assertEquals(list.loading, false);
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("hierarchy refresh invalidates inactive cached lists without I/O until reactivation", async () => {
  const rpc = new Rpc(() => {});
  const reads: {
    input: SessionListInput;
    intent: IntentIdentity;
    resolve(page: SessionListPage): void;
  }[] = [];
  rpc.call = (_method, input, options) =>
    new Promise((resolve) => {
      reads.push({
        input: input as SessionListInput,
        intent: (options as { intent: IntentIdentity }).intent,
        resolve: resolve as never,
      });
    }) as never;
  const owner = createSessionLists(rpc, () => 1), input = { directory: "/p" };
  const finish = (at: number, title: string) =>
    reads[at].resolve({
      items: [{
        id: "child",
        directory: input.directory,
        title,
        timeCreated: 1,
      }],
      older: null,
      load: {
        id: reads[at].intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 20 },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = owner.get(input);
    finish(0, "Old hierarchy");
    await tick();
    owner.activate({ directory: "/other" });
    owner.refresh();
    assertEquals(reads.length, 1, "hidden cache invalidation performs no read");
    assertStrictEquals(owner.get(input), list);
    assertEquals(
      reads.length,
      2,
      "reactivation must replace the old hierarchy",
    );
    finish(1, "Current hierarchy");
    await tick();
    assertEquals(list.items[0].title, "Current hierarchy");
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("reactivating an invalidated inactive list cannot join its old in-flight hierarchy read", async () => {
  const rpc = new Rpc(() => {});
  const reads: {
    intent: IntentIdentity;
    resolve(page: SessionListPage): void;
  }[] = [];
  rpc.call = (_method, _input, options) =>
    new Promise((resolve) => {
      reads.push({
        intent: (options as { intent: IntentIdentity }).intent,
        resolve: resolve as never,
      });
    }) as never;
  const owner = createSessionLists(rpc, () => 1), input = { directory: "/p" };
  const finish = (at: number, title: string) =>
    reads[at].resolve({
      items: [{
        id: "child",
        directory: input.directory,
        title,
        timeCreated: 1,
      }],
      older: null,
      load: {
        id: reads[at].intent.key,
        scope: { kind: "project-sessions", directory: input.directory },
        boundary: { kind: "page", limit: 20 },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = owner.get(input);
    owner.activate({ directory: "/other" });
    owner.refresh();
    assertEquals(reads.length, 1, "inactive invalidation starts no I/O");
    assertStrictEquals(owner.get(input), list);
    assertEquals(
      reads.length,
      2,
      "reactivation must not wait for an obsolete read",
    );
    finish(0, "Obsolete hierarchy");
    await tick();
    assertEquals(list.items, []);
    finish(1, "Current hierarchy");
    await tick();
    assertEquals(list.items[0].title, "Current hierarchy");
  } finally {
    owner.stop();
    rpc.close();
  }
});

Deno.test("non-retryable provider-auth failure stops automatic sessions.changed retries until explicit retry or reconnect", async () => {
  const rpc = new Rpc(() => {});
  let calls = 0;
  let signedOut = true;
  rpc.call = (_method, _input, options) => {
    calls++;
    const intent = (options as { intent: IntentIdentity }).intent;
    if (signedOut) {
      return Promise.reject(
        new RequestFailure({
          code: "provider-auth",
          retry: "none",
          diagnosticID: `diag-${calls}`,
          facts: { reason: "Sign in to provider in Settings > Providers" },
        }),
      ) as never;
    }
    return Promise.resolve({
      items: [{
        id: "ok",
        directory: "/otk",
        title: "Healthy",
        timeCreated: 1,
      }],
      older: null,
      load: {
        id: intent.key,
        scope: { kind: "project-sessions", directory: "/otk" },
        boundary: { kind: "page", limit: 20 },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    }) as never;
  };
  const owner = createSessionLists(rpc, () => 1);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = owner.get({ directory: "/otk" });
    await tick();
    assertEquals(calls, 1);
    assertEquals(list.readout.tag, "failed");

    // Repeated sessions.changed frames for the same project do not re-fire
    // sessions.list while a non-retryable provider-auth failure is active.
    for (let i = 0; i < 5; i++) {
      owner.receive({ t: "sessions.changed", directory: "/otk" });
      await tick();
    }
    assertEquals(calls, 1);

    // Explicit user Retry runs again and recovers cleanly once signed in.
    signedOut = false;
    assert(list.readout.tag === "failed" && list.readout.cause.action);
    list.readout.cause.action.run();
    await tick();
    assertEquals(calls, 2);
    assertEquals(list.readout.tag, "ready");
    assertEquals(list.items.map((item) => item.id), ["ok"]);
  } finally {
    owner.stop();
    rpc.close();
  }
});
