// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import { assertEquals, assertRejects } from "@std/assert";
import { DeliveryObservations } from "../delivery-observations.ts";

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
    scan({ prefix = "", limit }) {
      const items = [...data].filter(([key]) => key.startsWith(prefix))
        .slice(0, limit).map(function item([key, value]) {
          return { key, value };
        });
      return Promise.resolve({ items });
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
  const parentID = "opcv1-ses_parent" as SessionID;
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
