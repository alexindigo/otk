// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type { LedgerState } from "@otk/protocol";
import {
  DurableStore,
  type LedgerInput,
  PromptLedgerFiles,
  PromptLedgerReads,
  requestReadProjections,
  type StoreQueries,
} from "@otk/store";
import { promptAdmission } from "../../../core/features/prompt-ledger/writes.ts";
import type { Commands, Config } from "./fixtures/prompt-ledger-writer.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";

function reads(queries: StoreQueries, statePath: string) {
  return {
    ledger: new PromptLedgerReads<LedgerState>(queries, statePath),
    requests: requestReadProjections(queries),
  };
}
type Writer = DurableStore<Commands, ReturnType<typeof reads>, Config>;
const payload = JSON.stringify({
  parts: [{ kind: "text", text: "keep my input" }],
});
const prompt: LedgerInput = {
  sessionID: "session",
  messageID: "prompt",
  intent: "queue",
  payload,
  createdAt: 1,
  fingerprint: "first",
};

async function withWriter(
  run: (
    store: Writer,
    channel: BroadcastChannel,
    path: string,
    removals: Promise<void>[],
  ) => Promise<void>,
) {
  const path = await tempDir("prompt-writer-");
  const channel = new BroadcastChannel(`prompt-writer-${crypto.randomUUID()}`);
  const removals: Promise<void>[] = [];
  const files = new PromptLedgerFiles(path);
  try {
    const store: Writer = await DurableStore.open<
      Commands,
      ReturnType<typeof reads>,
      Config
    >({
      statePath: path,
      busyms: 0,
      config: { control: channel.name },
      workerURL: new URL("./fixtures/prompt-ledger-writer.ts", import.meta.url),
      reads: (queries) => reads(queries, path),
      apply(publication) {
        if (publication.name === "session.outbox.recall") {
          for (const reference of publication.value.change?.released ?? []) {
            removals.push(files.removeAcknowledged(reference));
          }
        }
        return undefined;
      },
    });
    try {
      await run(store, channel, path, removals);
    } finally {
      await store.close();
    }
  } finally {
    channel.close();
  }
}

async function receipt(store: Writer, method: string, intent_key: string) {
  const key = { principal: "user", client_id: "client", intent_key };
  const ts = Date.now();
  const issuedWindow = { id: `window-${intent_key}`, expires_at: ts + 300_000 };
  await store.execute({
    name: "requests.admit",
    input: {
      issuedWindow,
      record: {
        ...key,
        method,
        window_id: issuedWindow.id,
        fingerprint: "a".repeat(64),
        execution: "local",
        state: "queued",
        seq: 1,
        accepted_at: ts,
        updated_at: ts,
        retention_until: ts + 600_000,
        dispatched_at: null,
        owner_run: null,
        scope_session: "session",
        scope_directory: null,
        scope_resource: null,
        progress_code: null,
        progress_completed: null,
        progress_total: null,
        receipt_kind: null,
        receipt_json: null,
        error_code: null,
        error_retry: null,
        error_field: null,
        diagnostic_id: null,
      },
    },
  });
  return { key, expectedSeq: 1 };
}

async function enqueue(store: Writer, input = prompt, label = "enqueue") {
  const fence = await receipt(store, "session.outbox.enqueue", label);
  const ack = await store.execute({
    name: "session.outbox.enqueue",
    input: { ...input, ...fence },
  });
  assertEquals(store.read.requests.get(fence.key), ack.value.record);
  assertEquals(
    store.read.ledger.readPayload(
      store.read.ledger.get(input.sessionID, input.messageID)!,
    ),
    input.payload,
  );
}

for (const loseAck of [false, true]) {
  test(`prompt Recall keeps payload through ${loseAck ? "lost" : "held"} acknowledgement`, async function recallCustody() {
    await withWriter(async (store, channel, path, removals) => {
      await enqueue(store);
      const row = store.read.ledger.get(prompt.sessionID, prompt.messageID)!;
      assert(row.payloadRef);
      const target = {
        sessionID: prompt.sessionID,
        messages: [prompt.messageID],
        idle: false,
      };
      const failed = await receipt(
        store,
        "session.outbox.recall",
        "fail-recall",
      );
      assertEquals(
        (await assertRejects(() =>
          store.execute({
            name: "session.outbox.recall",
            input: { ...failed, ...target },
          }), Error)).name,
        "WriterRejected",
      );
      assertEquals(store.read.requests.get(failed.key)?.state, "queued");
      assertEquals(store.read.ledger.readPayload(row), payload);
      assertEquals(removals.length, 0);

      const fence = await receipt(
        store,
        "session.outbox.recall",
        "hold-recall",
      );
      const witness = Promise.withResolvers<string>();
      channel.addEventListener("message", ({ data }) => witness.resolve(data), {
        once: true,
      });
      const write = store.execute({
        name: "session.outbox.recall",
        input: { ...fence, ...target },
      });
      assertEquals(
        await bounded(
          "recall commit",
          Promise.race([
            witness.promise,
            write.then(() => "escaped"),
          ]),
        ),
        "committed-without-ack",
      );
      using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
      const disk = reads({
        get: (sql, ...args) => db.prepare(sql).get(...args),
        all: (sql, ...args) => db.prepare(sql).all(...args),
      }, path);
      assertEquals(
        disk.ledger.get(prompt.sessionID, prompt.messageID)?.payloadRef,
        null,
      );
      assertEquals(disk.requests.get(fence.key)?.state, "succeeded");
      assertEquals(store.read.requests.get(fence.key)?.state, "queued");
      assertEquals(
        store.read.ledger.get(prompt.sessionID, prompt.messageID)?.payloadRef,
        row.payloadRef,
      );
      assertEquals(store.read.ledger.readPayload(row), payload);
      assertEquals(removals.length, 0);
      if (loseAck) {
        const rejected = assertRejects(() => write, Error);
        store.terminate();
        assertEquals((await rejected).name, "WriterUnavailable");
        assertEquals(
          (await assertRejects(
            () =>
              store.execute({ name: "promptLedger.recover", input: undefined }),
            Error,
          )).name,
          "WriterUnavailable",
        );
        assertEquals(store.read.ledger.readPayload(row), payload);
        assertEquals(removals.length, 0);
      } else {
        channel.postMessage("release");
        assertEquals((await bounded("recall ack", write)).value.value, {
          recalled: true,
        });
        assertEquals(store.read.requests.get(fence.key)?.state, "succeeded");
        assertEquals(
          store.read.ledger.get(prompt.sessionID, prompt.messageID)?.payloadRef,
          null,
        );
        assertEquals(removals.length, 1);
        await removals[0];
        await assertRejects(
          () => Deno.stat(join(path, "prompt-outbox", row.payloadRef!)),
          Deno.errors.NotFound,
        );
      }
    });
  });
}

test("writer rejects stale admission generations and only recovers interrupted handoff to unknown", async function recoverPrompt() {
  await withWriter(async (store) => {
    await enqueue(store);
    const first = store.read.ledger.get(prompt.sessionID, prompt.messageID)!;
    const bad = await receipt(store, "session.outbox.recall", "wrong-seq");
    await assertRejects(() =>
      store.execute({
        name: "session.outbox.recall",
        input: {
          ...bad,
          expectedSeq: 0,
          sessionID: prompt.sessionID,
          messages: [prompt.messageID],
          idle: false,
        },
      })
    );
    assertEquals(
      store.read.ledger.get(prompt.sessionID, prompt.messageID),
      first,
    );
    const recall = await receipt(store, "session.outbox.recall", "recall");
    await store.execute({
      name: "session.outbox.recall",
      input: {
        ...recall,
        sessionID: prompt.sessionID,
        messages: [prompt.messageID],
        idle: false,
      },
    });
    await enqueue(store, {
      ...prompt,
      createdAt: 2,
      fingerprint: "second",
      afterRecall: first.fingerprint,
    }, "send-again");
    const second = store.read.ledger.get(prompt.sessionID, prompt.messageID)!;
    await store.execute({
      name: "promptLedger.fact",
      input: { expected: promptAdmission(second), fact: { type: "handoff" } },
    });
    assertEquals(
      (await store.execute({
        name: "promptLedger.fact",
        input: {
          expected: promptAdmission(first),
          generationOnly: true,
          fact: { type: "started", evidence: "native-reply" },
        },
      })).value,
      undefined,
    );
    await store.execute({ name: "promptLedger.recover", input: undefined });
    const recovered = store.read.ledger.get(
      prompt.sessionID,
      prompt.messageID,
    )!;
    assertEquals(recovered.state, {
      phase: "unknown",
      evidence: "handoff-interrupted",
    });
    assertEquals(store.read.ledger.readPayload(recovered), payload);
  });
});
