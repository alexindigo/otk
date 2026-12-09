// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { DurableStore } from "../durable-store.ts";
import type { RequestWriteCommands } from "../features/request-commands.ts";
import type { ReceiptKey } from "../features/requests.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { WriterRejected } from "../writer-transport.ts";
import { record } from "./request-fixture.ts";

function readReceipts(queries: StoreQueries) {
  return {
    window(id: string) {
      return queries.get("SELECT id FROM request_windows WHERE id=?", id)?.id;
    },
    receipt({ principal, client_id, intent_key }: ReceiptKey) {
      const row = queries.get(
        "SELECT * FROM request_receipts WHERE principal=? AND client_id=? AND intent_key=?",
        principal,
        client_id,
        intent_key,
      );
      return row && { ...row };
    },
  };
}

function openRequests(statePath: string, acknowledgements: string[]) {
  return DurableStore.open<
    RequestWriteCommands,
    ReturnType<typeof readReceipts>
  >({
    statePath,
    busyms: 0,
    config: undefined,
    workerURL: new URL("./fixtures/request-writer.ts", import.meta.url),
    reads: readReceipts,
    apply({ name }) {
      acknowledgements.push(name);
    },
  });
}

Deno.test("request admission rolls back an issued window when the receipt insert fails", async function rollsBackAdmission() {
  const path = Deno.makeTempDirSync();
  const acknowledgements: string[] = [];
  try {
    const store = await openRequests(path, acknowledgements);
    const issuedWindow = { id: "borrowed-window", expires_at: 100 };
    const rejected = record(issuedWindow.id, "force-insert-failure");
    const accepted = record(issuedWindow.id, "replacement");
    try {
      await assertRejects(
        () =>
          store.execute({
            name: "requests.admit",
            input: { record: rejected, issuedWindow },
          }),
        WriterRejected,
        "test receipt insert failed",
      );
      assertEquals(store.read.window(issuedWindow.id), undefined);
      assertEquals(store.read.receipt(rejected), undefined);
      assertEquals(acknowledgements, []);
      // If the failed transaction left the window behind, this would admit.
      await assertRejects(
        () =>
          store.execute({
            name: "requests.admit",
            input: { record: accepted },
          }),
        WriterRejected,
        "Request window expired, unknown or beyond receipt retention",
      );
      const { value } = await store.execute({
        name: "requests.admit",
        input: { record: accepted, issuedWindow },
      });
      assertEquals(value.inserted, true);
      assertEquals(value.record, store.read.receipt(accepted));
      assertEquals(store.read.window(issuedWindow.id), issuedWindow.id);
      assertEquals(acknowledgements, ["requests.admit"]);
    } finally {
      await store.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("request commands serialize admission, CAS and checkpoint fences before bounded sweep", async function serializesReceiptCommands() {
  const path = Deno.makeTempDirSync();
  const acknowledgements: string[] = [];
  try {
    const store = await openRequests(path, acknowledgements);
    try {
      const { value: window } = await store.execute({
        name: "requests.window",
        input: { now: 0, durationMs: 100 },
      });
      assertEquals(window.expires_at, 100);
      const input = { ...record(window.id), execution: "native" as const };
      const [first, retry] = await Promise.all([
        store.execute({ name: "requests.admit", input: { record: input } }),
        store.execute({ name: "requests.admit", input: { record: input } }),
      ]);
      assertEquals(first.value.inserted, true);
      assertEquals(retry.value, {
        inserted: false,
        record: first.value.record,
      });

      const patch = {
        state: "running" as const,
        scope_instance: "host",
        dispatched_at: 20,
        owner_run: "writer-proof",
        receipt_kind: "effect-pending",
        receipt_json: '{"id":"effect"}',
        updated_at: 20,
      };
      const results = Promise.allSettled([
        store.execute({
          name: "requests.transition",
          input: { key: input, expectedSeq: 1, patch },
        }),
        store.execute({
          name: "requests.transition",
          input: { key: input, expectedSeq: 1, patch: { state: "failed" } },
        }),
      ]);
      patch.receipt_json = '{"id":"caller-changed"}';
      const [winner, loser] = await results;
      if (winner.status !== "fulfilled") throw winner.reason;
      assertEquals(winner.value.value.seq, 2);
      assertEquals(winner.value.value.receipt_json, '{"id":"effect"}');
      assertEquals(winner.value.value, store.read.receipt(input));
      if (loser.status !== "rejected") throw new Error("Stale CAS committed");
      assertEquals(loser.reason instanceof WriterRejected, true);
      assertEquals(loser.reason.message, "Request sequence conflict");

      for (
        const patch of [{ scope_instance: "other" }, { dispatched_at: null }]
      ) {
        await assertRejects(
          () =>
            store.execute({
              name: "requests.transition",
              input: { key: input, expectedSeq: 2, patch },
            }),
          WriterRejected,
          "Request transition regressed",
        );
      }
      assertEquals(store.read.receipt(input), winner.value.value);
      const spare = record(window.id, "still-active");
      await store.execute({ name: "requests.admit", input: { record: spare } });
      await store.execute({
        name: "requests.transition",
        input: { key: input, expectedSeq: 2, patch: { state: "succeeded" } },
      });
      const sweep = {
        name: "requests.sweep",
        input: { now: 301, limit: 1 },
      } as const;
      assertEquals((await store.execute(sweep)).value, 1);
      assertEquals(store.read.receipt(input), undefined);
      assertEquals(store.read.receipt(spare)?.state, "queued");
      assertEquals(store.read.window(window.id), window.id);
      await store.execute({
        name: "requests.transition",
        input: { key: spare, expectedSeq: 1, patch: { state: "released" } },
      });
      assertEquals((await store.execute(sweep)).value, 1);
      assertEquals(store.read.receipt(spare), undefined);
      assertEquals(store.read.window(window.id), undefined);
      assertEquals(acknowledgements, [
        "requests.window",
        "requests.admit",
        "requests.admit",
        "requests.transition",
        "requests.admit",
        "requests.transition",
        "requests.sweep",
        "requests.transition",
        "requests.sweep",
      ]);
    } finally {
      await store.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
