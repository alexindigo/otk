// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { DEFAULT_PREFS, SHELL_CHROME_FIELDS } from "@otk/protocol";
import {
  DurableStore,
  type ReceiptKey,
  type RequestRecord,
  type RequestWriteCommands,
  type StoreQueries,
  type WriterPublication,
} from "@otk/store";
import {
  preferencesReceipt,
  prefsOptions,
} from "../../../core/features/prefs.ts";
import type { PreferenceCompletionCommands } from "../../../core/storage/preference-commands.ts";
function preferenceRecord(
  window: string,
  key: string,
  method: string,
): RequestRecord {
  return {
    origin: null,
    principal: "u",
    client_id: "client",
    intent_key: key,
    window_id: window,
    method,
    fingerprint: "a".repeat(64),
    execution: "local",
    state: "queued",
    seq: 1,
    accepted_at: 10,
    updated_at: 10,
    retention_until: 300,
    dispatched_at: null,
    owner_run: null,
    scope_session: null,
    scope_directory: "/p",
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
  };
}
import { tempDir, test } from "../../support/resources.ts";

type Commands = PreferenceCompletionCommands & RequestWriteCommands;

async function assertWriterRejects(
  run: () => Promise<unknown>,
  message: string,
) {
  assertEquals(
    (await assertRejects(run, Error, message)).name,
    "WriterRejected",
  );
}

function preferenceQueries(queries: StoreQueries) {
  return {
    pref(key: string) {
      const row = queries.get("SELECT value FROM prefs WHERE key=?", key);
      return row && JSON.parse(String(row.value));
    },
    score(directory: string, path: string) {
      return queries.get(
        "SELECT score FROM frecency WHERE directory=? AND path=?",
        directory,
        path,
      )?.score;
    },
    receipt(key: ReceiptKey) {
      return queries.get(
        "SELECT * FROM request_receipts WHERE principal=? AND client_id=? AND intent_key=?",
        key.principal,
        key.client_id,
        key.intent_key,
      );
    },
  };
}

async function openPreferences() {
  const published: WriterPublication<PreferenceCompletionCommands>[] = [];
  const store = await DurableStore.open<
    Commands,
    ReturnType<typeof preferenceQueries>
  >({
    statePath: await tempDir("preference-writer-"),
    busyms: 0,
    workerURL: new URL("./fixtures/preference-writer.ts", import.meta.url),
    config: undefined,
    reads: preferenceQueries,
    apply(publication) {
      if (
        publication.name === "prefs.completeSet" ||
        publication.name === "frecency.completeBump"
      ) {
        published.push(publication);
      }
      return undefined;
    },
  });
  return { store, published };
}

async function admitWrite(
  store: Awaited<ReturnType<typeof openPreferences>>["store"],
  method: "prefs.set" | "frecency.bump",
  intent: string,
) {
  const issuedWindow = { id: `window-${intent}`, expires_at: 100 };
  const pending = preferenceRecord(issuedWindow.id, intent, method);
  await store.execute({
    name: "requests.admit",
    input: { record: pending, issuedWindow },
  });
  const { principal, client_id, intent_key } = pending;
  return {
    key: { principal, client_id, intent_key },
    expectedSeq: pending.seq,
  };
}

test("preference worker acknowledges layout replacement with its original receipt and commit fields", async function completePreference() {
  const { store, published } = await openPreferences();
  try {
    const completion = await admitWrite(store, "prefs.set", "layout");
    const layout = { ...DEFAULT_PREFS.shellLayout, discoveredCollapsed: true };
    const input = { ...completion, keyName: "shellLayout", value: layout };
    const wrong = await admitWrite(store, "frecency.bump", "wrong-method");
    await assertWriterRejects(
      () =>
        store.execute({
          name: "prefs.completeSet",
          input: { ...input, ...wrong },
        }),
      "Receipt does not match preference command",
    );
    assertEquals(store.read.receipt(wrong.key)?.state, "queued");
    await assertWriterRejects(
      () =>
        store.execute({
          name: "prefs.completeSet",
          input: { ...input, expectedSeq: 2 },
        }),
      "Request sequence conflict",
    );
    assertEquals(store.read.pref("shellLayout"), undefined);
    assertEquals(store.read.receipt(completion.key)?.state, "queued");
    assertEquals(published, []);

    const command = store.execute({ name: "prefs.completeSet", input });
    layout.discoveredCollapsed = false;
    const { value } = await command;
    assertEquals(value.value.shellLayout.discoveredCollapsed, true);
    assertEquals(value.value.shellLayout, store.read.pref("shellLayout"));
    assertEquals(value.layoutFields, [
      ...SHELL_CHROME_FIELDS,
      "discoveredCollapsed",
    ]);
    assertEquals(value.record, store.read.receipt(completion.key));
    assertEquals(value.record.state, "succeeded");
    assertEquals(
      preferencesReceipt(prefsOptions).restore(value.record),
      value.value,
    );
    assertEquals(published.map(({ value }) => value), [value]);

    const next = await admitWrite(store, "prefs.set", "subsequent");
    await store.execute({
      name: "prefs.completeSet",
      input: { ...next, keyName: "shellLayout", value: layout },
    });
    assertEquals(store.read.pref("shellLayout").discoveredCollapsed, false);
    assertEquals(
      preferencesReceipt(prefsOptions).restore(value.record).shellLayout
        .discoveredCollapsed,
      true,
    );
    const ordinary = await admitWrite(store, "prefs.set", "ordinary");
    await assertWriterRejects(
      () =>
        store.execute({
          name: "prefs.completeSet",
          input: { ...ordinary, keyName: "thinking", value: false },
        }),
      "Invalid preference key or value",
    );
    assertEquals(store.read.pref("thinking"), undefined);
    const saved = await store.execute({
      name: "prefs.completeSet",
      input: { ...ordinary, keyName: "thinking", value: "show" },
    });
    assertEquals(saved.value.layoutFields, []);
    assertEquals(saved.value.value.thinking, "show");
  } finally {
    await store.close();
  }
});

test("frecency worker rolls back a bump when its receipt rejects and acknowledges one canonical patch", async function completeFrecency() {
  const { store, published } = await openPreferences();
  try {
    const completion = await admitWrite(store, "frecency.bump", "bump");
    const input = {
      ...completion,
      directory: "/project/.",
      path: "dir/../file",
    };
    await assertWriterRejects(
      () =>
        store.execute({
          name: "frecency.completeBump",
          input: { ...input, path: "bad\0path" },
        }),
      "Invalid frecency path length or value",
    );
    await assertWriterRejects(
      () =>
        store.execute({
          name: "frecency.completeBump",
          input: { ...input, expectedSeq: 2 },
        }),
      "Request sequence conflict",
    );
    assertEquals(store.read.score("/project", "/project/file"), undefined);
    assertEquals(store.read.receipt(completion.key)?.state, "queued");
    assertEquals(published, []);

    const { value } = await store.execute({
      name: "frecency.completeBump",
      input,
    });
    assertEquals(value.record, store.read.receipt(completion.key));
    assertEquals(value.record.state, "succeeded");
    assertEquals(value.record.receipt_kind, "frecency-bumped");
    assertEquals(
      value.record.receipt_json,
      JSON.stringify({ time: value.value.time }),
    );
    assertEquals(value.value.changes, [{
      directory: "/project",
      upsert: [{ path: "/project/file", score: 1, last: value.value.time }],
      remove: [],
    }]);
    assertEquals(published.map(({ value }) => value), [value]);
    await assertWriterRejects(
      () => store.execute({ name: "frecency.completeBump", input }),
      "Request sequence conflict",
    );
    assertEquals(store.read.score("/project", "/project/file"), 1);
    assertEquals(published.length, 1);
  } finally {
    await store.close();
  }
});
