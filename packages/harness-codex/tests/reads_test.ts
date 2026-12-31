// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { CodexError } from "../rpc.ts";
import { call, fixture } from "./fixture.ts";
import type { Reply } from "./server.ts";

const id = ids.encode("th");

/** A thread of finished turns, served newest first like Codex does. */
function turnsList(count: number): Reply {
  const turns = Array.from({ length: count }, (_, n) => ({
    id: `t${n}`,
    status: "completed",
    // Equal clocks: only the native order can sort these.
    startedAt: 1,
    completedAt: 1,
    items: [{
      type: "userMessage",
      id: `u${n}`,
      clientId: `m${n}`,
      content: [{ type: "text", text: `Prompt ${n}` }],
      startedAtMs: 1000,
    }],
  })).toReversed();
  return ({ cursor, limit, itemsView, threadId }) => {
    if (threadId !== "th") {
      throw new CodexError(-32600, `thread not loaded: ${threadId}`);
    }
    const start = Number(cursor ?? 0), end = start + Number(limit);
    return {
      data: turns.slice(start, end).map((turn) =>
        itemsView === "full" ? turn : { ...turn, items: [] }
      ),
      nextCursor: end < turns.length ? String(end) : null,
    };
  };
}

Deno.test("history pages run oldest first with one order across pages", async () => {
  const f = fixture({ "thread/turns/list": turnsList(12) });
  await f.start();
  const seen: string[] = [], orders: number[] = [];
  let before: string | undefined;
  do {
    const page = await f.adapter.messages.list({ id, before }, call);
    seen.unshift(...page.items.map((message) => message.id));
    orders.unshift(...page.items.map((message) => message.sourceOrder!));
    before = page.older;
  } while (before);
  assertEquals(seen, Array.from({ length: 12 }, (_, n) => `m${n}`));
  assertEquals(orders, orders.toSorted((a, b) => a - b));
  assertEquals(new Set(orders).size, 12);
  await f.adapter.stop();
});

Deno.test("reads never load a thread or start work", async () => {
  const f = fixture({
    "thread/turns/list": turnsList(7),
    "thread/list": () => ({ data: [], nextCursor: null }),
    "thread/read": () => ({ thread: { id: "th", cwd: "/w" } }),
  });
  await f.start();
  await f.adapter.messages.list({ id }, call);
  const found = await f.adapter.messages.get!({ id, messageID: "m0" }, call);
  assertEquals(found.message?.id, "m0");
  const missing = await f.adapter.messages.get!({ id, messageID: "x" }, call);
  assertEquals(missing.message, undefined);
  await f.adapter.sessions.get({ id }, call);
  await f.adapter.sessions.list({}, call);
  await f.adapter.sessions.identities({ ids: [id] }, call);
  await f.adapter.sessions.children({ id }, call);
  assertEquals(
    new Set(f.server.methods()),
    new Set([
      "account/read",
      "initialize",
      "initialized",
      "thread/turns/list",
      "thread/list",
      "thread/read",
    ]),
  );
  await f.adapter.stop();
});

Deno.test("a thread Codex does not have is reported as gone", async () => {
  const f = fixture({
    "thread/turns/list": turnsList(1),
    "thread/list": () => ({ data: [], nextCursor: null }),
    "thread/read": () => {
      throw new CodexError(-32600, "thread not loaded: other");
    },
  });
  await f.start();
  const other = ids.encode("other");
  for (
    const read of [
      () => f.adapter.messages.list({ id: other }, call),
      () => f.adapter.sessions.get({ id: other }, call),
    ]
  ) {
    const failure = await assertRejects(read, AdapterFailure);
    assertEquals(failure.facts, { sessionAbsent: true });
  }
  await f.adapter.stop();
});

Deno.test("the instance connects once, and history returns after a crash", async () => {
  const f = fixture({ "thread/turns/list": turnsList(2) });
  await f.start();
  const before = await f.adapter.messages.list({ id }, call);
  await f.server.child.exit();
  await f.until(() => f.states().length === 4);
  assertEquals(f.states(), [
    "connecting",
    "connected",
    "connecting",
    "connected",
  ]);
  assertEquals(await f.adapter.messages.list({ id }, call), before);
  assertEquals(
    f.observed.filter((event) =>
      event.kind === "sessions" && event.value.bootstrapped
    ).length,
    1,
  );
  await f.adapter.stop();
  assertEquals(f.observed.at(-1)?.kind, "close");
  await assertRejects(
    () => f.adapter.messages.list({ id }, call),
    AdapterFailure,
  );
});

Deno.test("a start that fails leaves nothing running and can be repeated", async () => {
  let ready = false;
  const f = fixture({
    initialize: () => {
      if (!ready) throw new CodexError(-32603, "config is broken");
      return {};
    },
  });
  await assertRejects(f.start, AdapterFailure, "Codex is not running.");
  assertEquals(f.server.child.ended, true);
  ready = true;
  await f.start();
  await f.adapter.stop();
});
