// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { requestReadProjections } from "../features/requests.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { WriterRejected, WriterUnavailable } from "../writer-transport.ts";
import { record } from "./request-fixture.ts";

function openRequests(statePath: string) {
  return openApplicationDurableStore({
    statePath,
    busyms: 0,
    reads: (queries: StoreQueries) => ({
      requests: requestReadProjections(queries),
    }),
  });
}

Deno.test("durable request projections advance after acknowledgement and preserve receipt CAS", async function observesAcknowledgedReceipts() {
  const path = Deno.makeTempDirSync();
  try {
    const store = await openRequests(path);
    try {
      const requests = new DurableRequestRepository(store);
      const window = await requests.window(0, 100);
      assertEquals(requests.windowInfo(window.id), window);

      // Like the synchronous store, admission can atomically persist a borrowed window.
      const borrowed = { id: "borrowed", expires_at: 100 };
      const local = record(borrowed.id, "local");
      const pending = requests.admit(local, borrowed);
      void pending.catch(() => {});
      assertEquals(requests.windowInfo(borrowed.id), undefined);
      assertEquals(requests.get(local), undefined);
      assertEquals(requests.inFlight(undefined, 1), []);
      assertEquals(requests.activeCount(local.principal), 0);

      const admitted = await pending;
      assertEquals(admitted.inserted, true);
      assertEquals(requests.windowInfo(borrowed.id), borrowed);
      assertEquals(requests.get(local), admitted.record);
      assertEquals(requests.inFlight(undefined, 1), [admitted.record]);
      assertEquals(requests.activeCount(local.principal, true), 1);
      assertEquals(await requests.admit(local), {
        inserted: false,
        record: admitted.record,
      });

      const legacyRead = {
        ...record(window.id, "read"),
        execution: "read",
      } as const;
      const legacy = await requests.admit(legacyRead);
      assertEquals(requests.inFlight(local, 1), [legacy.record]);
      assertEquals(requests.activeCount(local.principal), 2);
      assertEquals(requests.activeCount(local.principal, true), 1);
      assertEquals(requests.activeCount("another-principal"), 0);

      const transition = requests.transition(local, 1, {
        state: "succeeded",
        updated_at: 20,
      });
      void transition.catch(() => {});
      const stale = assertRejects(
        () => requests.transition(local, 1, { state: "failed" }),
        WriterRejected,
        "Request sequence conflict",
      );
      void stale.catch(() => {});
      assertEquals(requests.get(local)?.seq, 1);
      const [settled] = await Promise.all([transition, stale]);
      assertEquals(settled.seq, 2);
      assertEquals(settled.state, "succeeded");
      assertEquals(requests.get(local), settled);
      assertEquals(requests.activeCount(local.principal, true), 0);
      assertEquals(requests.inFlight(undefined, 1), [legacy.record]);

      assertEquals(await requests.sweep(301, 1), 1);
      assertEquals(requests.get(local), undefined);
      assertEquals(requests.windowInfo(borrowed.id), undefined);
      assertEquals(requests.get(legacyRead), legacy.record);
    } finally {
      await store.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("durable request writes reject after writer retirement without fallback", async function rejectsWithoutFallback() {
  const path = Deno.makeTempDirSync();
  try {
    const store = await openRequests(path);
    const window = { id: "retained", expires_at: 100 };
    const retained = record(window.id, "retained");
    const absent = record(window.id, "no-fallback");
    const terminal = record(window.id, "terminal");
    try {
      const requests = new DurableRequestRepository(store);
      const { record: admitted } = await requests.admit(retained, window);
      await requests.admit(terminal);
      const settled = await requests.transition(terminal, 1, {
        state: "released",
      });

      store.terminate();
      await assertRejects(() => requests.window(0, 100), WriterUnavailable);
      await assertRejects(() => requests.admit(absent), WriterUnavailable);
      await assertRejects(
        () => requests.transition(retained, 1, { state: "running" }),
        WriterUnavailable,
      );
      await assertRejects(() => requests.sweep(301, 1), WriterUnavailable);
      assertEquals(requests.get(retained), admitted);
      assertEquals(requests.get(absent), undefined);
      assertEquals(requests.get(terminal), settled);
    } finally {
      await store.close();
    }

    const reopened = await openRequests(path);
    try {
      const requests = new DurableRequestRepository(reopened);
      assertEquals(requests.get(retained)?.seq, 1);
      assertEquals(requests.get(absent), undefined);
      assertEquals(requests.get(terminal)?.state, "released");
    } finally {
      await reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
