// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  type SessionListResult,
  settleSessionListRead,
} from "../session-lists.ts";

function page(generation: string): SessionListResult {
  return { items: [], older: null, generation };
}

Deno.test("session list settlement stores only the replacement page", async () => {
  let generation = "old";
  const held = Promise.withResolvers<SessionListResult>();
  const attempts: string[] = [], stored: SessionListResult[] = [];
  const fresh = page("new");
  const pending = settleSessionListRead({
    signal: new AbortController().signal,
    generation: () => generation,
    read: (accepted) => {
      attempts.push(accepted);
      return accepted === "old" ? held.promise : Promise.resolve(fresh);
    },
    store: (value) => stored.push(value),
  });

  generation = "new";
  held.resolve(page("old"));
  assertStrictEquals(await pending, fresh);
  assertEquals(attempts, ["old", "new"]);
  assertEquals(stored, [fresh]);
});

Deno.test("session list settlement prioritizes caller abort over supersession", async () => {
  let generation = "old";
  const abort = new AbortController(), reason = new Error("caller cancelled");
  const held = Promise.withResolvers<SessionListResult>();
  let attempts = 0;
  const pending = settleSessionListRead({
    signal: abort.signal,
    generation: () => generation,
    read: () => {
      attempts++;
      return held.promise;
    },
    store: () => {
      throw new Error("cancelled page reached the cache");
    },
  });

  generation = "new";
  abort.abort(reason);
  held.reject(new Error("obsolete transport failure"));
  assertStrictEquals(await assertRejects(() => pending), reason);
  assertEquals(attempts, 1);
});

Deno.test("session list settlement propagates a same-generation failure", async () => {
  const failure = new Error("native read failed");
  let attempts = 0;
  const reason = await assertRejects(
    () =>
      settleSessionListRead({
        signal: new AbortController().signal,
        generation: () => "unchanged",
        read: () => {
          assertEquals(++attempts, 1);
          return Promise.reject(failure);
        },
        store: () => {
          throw new Error("failed page reached the cache");
        },
      }),
    Error,
    failure.message,
  );
  assertStrictEquals(reason, failure);
  assertEquals(attempts, 1);
});

Deno.test("session list settlement attempts each newly observed generation only once", async () => {
  let generation = "first";
  const attempts: string[] = [], stored: SessionListResult[] = [];
  const result = await settleSessionListRead({
    signal: new AbortController().signal,
    generation: () => generation,
    read: (accepted) => {
      attempts.push(accepted);
      switch (accepted) {
        case "first":
          generation = "second";
          return Promise.reject(new Error("preparing source retired"));
        case "second":
          generation = "third";
          return Promise.resolve(page(accepted));
        default:
          return Promise.resolve(page(accepted));
      }
    },
    store: (value) => stored.push(value),
  });
  assertEquals(attempts, ["first", "second", "third"]);
  assertEquals(stored, [page("third")]);
  assertEquals(result, page("third"));
});

Deno.test("session list settlement accepts a generation established by source preparation", async () => {
  let generation = "unprepared", attempts = 0;
  const stored: SessionListResult[] = [];
  const result = await settleSessionListRead({
    signal: new AbortController().signal,
    generation: () => generation,
    read: (_, acceptSource) => {
      attempts++;
      generation = "prepared";
      return Promise.resolve(page(acceptSource()));
    },
    store: (value) => stored.push(value),
  });
  assertEquals(attempts, 1);
  assertEquals(stored, [page("prepared")]);
  assertEquals(result, page("prepared"));
});

Deno.test("session list settlement never replays a retired continuation", async () => {
  let generation = "old", attempts = 0;
  const retired = new Error("continuation retired");
  const failure = await assertRejects(() =>
    settleSessionListRead({
      signal: new AbortController().signal,
      generation: () => generation,
      read: (accepted) => {
        attempts++;
        generation = "new";
        return Promise.resolve(page(accepted));
      },
      store: () => {
        throw new Error("retired continuation reached the cache");
      },
      retiredContinuation: () => retired,
    })
  );
  assertStrictEquals(failure, retired);
  assertEquals(attempts, 1);
});
