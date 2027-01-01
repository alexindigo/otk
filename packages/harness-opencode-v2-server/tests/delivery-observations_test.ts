// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  DeliveryObservations,
  observationKey,
  type ObservationKeyCursor,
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
    scan({ prefix = "", cursor, limit = 100 }) {
      const sorted = [...data]
        .filter(([key]) =>
          key.startsWith(prefix) && (cursor === undefined || key > cursor)
        )
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const slice = sorted.slice(0, limit);
      const items = slice.map(function item([key, value]) {
        return { key, value };
      });
      return Promise.resolve({
        items,
        ...(sorted.length > limit ? { cursor: slice.at(-1)![0] } : {}),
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

Deno.test("observationKey produces instance-scoped monotonic t- keys sorting after legacy UUIDs and obs keys", () => {
  const c1: ObservationKeyCursor = { lastMs: 0, seq: 0 };
  const c2: ObservationKeyCursor = { lastMs: 0, seq: 0 };

  const k1 = observationKey(c1, 1000, "u1");
  const k2 = observationKey(c1, 1000, "u2"); // same-ms burst increments seq
  const k3 = observationKey(c1, 900, "u3"); // backward clock skew stays monotonic
  const k4 = observationKey(c1, 1001, "u4"); // clock advance resets seq to 0
  const other = observationKey(c2, 1000, "u1"); // independent cursor does not interfere

  assert(k1.startsWith("native.delivery.t-"));
  assert(k1 < k2 && k2 < k3 && k3 < k4);
  assertEquals(k1, other);
  assert(k4.includes("-000000-u4"));

  // Legacy hex UUID keys ("0"-"9", "a"-"f") and "obs..." test keys sort strictly before "t-".
  for (
    const legacy of [
      "native.delivery.00000000-0000-4000-8000-000000000000",
      "native.delivery.ffffffff-ffff-4fff-bfff-ffffffffffff",
      "native.delivery.obs-999",
    ]
  ) {
    assert(legacy < k1, `expected ${legacy} < ${k1}`);
  }
});

Deno.test("DeliveryObservations round-trips full: true and paginates via pendingPage", async () => {
  const area = records();
  const obs = new DeliveryObservations(() => area);
  const { signal } = new AbortController();
  const parentID = "opcv2-ses_parent" as SessionID;

  await obs.remember({ parentID, refresh: true, full: true }, signal);
  await obs.remember(
    { parentID, witness: { id: "m1" }, full: true },
    signal,
  );
  await obs.remember({ parentID }, signal);

  const page1 = await obs.pendingPage(2, signal);
  assertEquals(page1.items.length, 2);
  assert(page1.cursor !== undefined);
  assertEquals(page1.items[0].observation, {
    parentID,
    refresh: true,
    full: true,
  });
  assertEquals(page1.items[1].observation, {
    parentID,
    witness: { id: "m1" },
    full: true,
  });

  const page2 = await obs.pendingPage(2, signal, page1.cursor);
  assertEquals(page2.items.length, 1);
  assertEquals(page2.cursor, undefined);
  assertEquals(page2.items[0].observation, { parentID });
});
