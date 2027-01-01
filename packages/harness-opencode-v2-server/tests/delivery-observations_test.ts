// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  DeliveryObservations,
  observationKey,
} from "../delivery-observations.ts";

function records(): Storage {
  const data = new Map<string, unknown>();
  return {
    get({ key }) {
      return Promise.resolve({ value: data.get(key) });
    },
    put({ key, value }) {
      data.set(key, value);
      return Promise.resolve({});
    },
    delete({ key }) {
      data.delete(key);
      return Promise.resolve({});
    },
    scan({ prefix = "", cursor, limit = 64 }) {
      const matched = [...data]
        .filter(([key]) =>
          key.startsWith(prefix) && (cursor === undefined || key > cursor)
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const slice = matched.slice(0, limit);
      const items = slice.map(function item([key, value]) {
        return { key, value };
      });
      return Promise.resolve({
        items,
        ...(slice.length < matched.length ? { cursor: items.at(-1)!.key } : {}),
      });
    },
    batch({ writes }) {
      for (const write of writes) {
        if (write.kind === "put") data.set(write.key, write.value);
        else data.delete(write.key);
      }
      return Promise.resolve({});
    },
  };
}

Deno.test("delivery observations preserve exact witness keys and retire only the admitted cut", async function verifyDeliveryObservationCut() {
  const area = records();
  const adapter = new DeliveryObservations(() => area);
  const reader = new DeliveryObservations(() => area);
  const { signal } = new AbortController();
  const parentID = "opcv2-ses_parent" as SessionID;
  const first = { parentID, witness: { id: "message", call: "tool" } };
  await adapter.remember(first, signal);
  const cut = await reader.pending(1, signal);
  assertEquals(cut.map(({ observation }) => observation), [first]);

  const added = { parentID, refresh: true as const };
  await adapter.remember(added, signal);
  await reader.retire(cut.map(({ key }) => key), signal);
  assertEquals(
    (await reader.pending(2, signal)).map(({ observation }) => observation),
    [added],
  );

  const stopped = AbortSignal.abort(new Error("Retired"));
  await assertRejects(() => adapter.remember({ parentID }, stopped));
  assertEquals((await reader.pending(2, signal)).length, 1);
});

Deno.test("observationKey generates strictly ascending FIFO keys across bursts and clock regressions", () => {
  const base = Date.now() + 10_000;
  const keys: string[] = [];
  for (let i = 0; i < 10; i++) keys.push(observationKey(base));
  keys.push(observationKey(base - 500));
  keys.push(observationKey(base + 1));
  for (let i = 1; i < keys.length; i++) {
    assert(
      keys[i - 1] < keys[i],
      `Expected ${keys[i - 1]} < ${keys[i]} at index ${i}`,
    );
  }
});

Deno.test("DeliveryObservations round-trips full: true and paginates FIFO with pendingPage", async () => {
  const area = records();
  const adapter = new DeliveryObservations(() => area);
  const reader = new DeliveryObservations(() => area);
  const { signal } = new AbortController();
  const parentID = "opcv2-ses_parent" as SessionID;
  const items = [
    { parentID, witness: { id: "msg_1" } },
    { parentID, refresh: true as const, full: true as const },
    { parentID, witness: { id: "msg_2", call: "call_2" }, full: true as const },
    { parentID, refresh: true as const },
    { parentID, witness: { id: "msg_3" } },
  ];
  for (const item of items) await adapter.remember(item, signal);

  const collected: unknown[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await reader.pendingPage(2, signal, cursor);
    pages++;
    collected.push(...page.items.map(({ observation }) => observation));
    cursor = page.cursor;
  } while (cursor !== undefined);

  assertEquals(pages, 3);
  assertEquals(collected, items);
});
