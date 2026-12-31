// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Process } from "@otk/contract";
import {
  legacyRecordStorage,
  testPluginRecords,
} from "../../../tests/support/record-storage.ts";
import { decodeStorageRecord, encodeStorageRecord } from "../acp.ts";
import { directory, fake, fixture } from "./fixture.ts";

function cliModels(
  read: () => { stdout: string; stderr?: string },
): Pick<Process, "run" | "output"> {
  let runs = 0;
  const outputs = new Map<string, { stdout: string; stderr: string }>();
  return {
    run() {
      const handle = `probe-${++runs}`;
      const result = read();
      outputs.set(handle, {
        stdout: result.stdout,
        stderr: result.stderr ?? "",
      });
      return Promise.resolve({ handle });
    },
    output({ handle }) {
      const result = outputs.get(handle) ?? { stdout: "", stderr: "" };
      return Promise.resolve({
        stdout: new Response(result.stdout).body!,
        stderr: new Response(result.stderr).body!,
      });
    },
  };
}

Deno.test("storage record codec round-trips JSON text and tolerates malformed or pre-parsed values", () => {
  const value = {
    model: { configId: "model", values: [{ id: "a", name: "A" }] },
  };
  const encoded = encodeStorageRecord(value);
  assertEquals(typeof encoded, "string");
  assertEquals(decodeStorageRecord(encoded), value);
  assertEquals(decodeStorageRecord(value), value);
  assertEquals(decodeStorageRecord("{broken"), undefined);
  assertEquals(decodeStorageRecord(undefined), undefined);
});

Deno.test("ACP persists directory catalog and session selections in real SQLite legacyRecordStorage across restart", async () => {
  const dir = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "agy-sqlite-storage-",
  });
  const records = testPluginRecords(dir);
  const descriptor = { id: "d8d24d9c-28c6-4290-aa88-897db4c87114" };
  try {
    const scope1 = records.store.scopeInstance(descriptor);
    const peer1 = fake(false, {
      extraModels: ["gemini-4-neon"],
      extraModes: ["plan"],
    });
    const first = fixture(
      peer1,
      legacyRecordStorage(scope1),
      cliModels(() => ({
        stdout: "fixture-base\tFixture model\ngemini-4-neon\tGemini 4 Neon\n",
      })),
    );
    let createdSessionID = "";
    try {
      await first.adapter.core.start(first.sink);
      await first.adapter.capabilities.catalogs!.demand(directory, {
        kinds: ["models"],
        intent: "consumer",
      });
      const created = await first.adapter.core.createSession({
        directory,
        title: "Persisted session",
      });
      createdSessionID = created.id;
      await first.adapter.capabilities.prompt!.prompt({
        sessionID: createdSessionID,
        mode: "normal",
        messageID: "msg-save",
        agent: "plan",
        model: { provider: "antigravity", model: "gemini-4-neon" },
        selectionEdits: ["agent", "model"],
        parts: [{ kind: "text", text: "No tool" }],
      });
    } finally {
      await first.adapter.core.stop();
    }

    const savedCatalog = scope1.get("catalogs.directory.config");
    assert(
      savedCatalog?.includes("gemini-4-neon"),
      `Expected catalogs.directory.config in plugin_storage, got ${
        String(savedCatalog)
      }`,
    );
    const savedSelection = scope1.get(`sessions.selection/${createdSessionID}`);
    assert(
      savedSelection?.includes("gemini-4-neon") &&
        savedSelection?.includes("plan"),
      `Expected sessions.selection record in plugin_storage, got ${
        String(savedSelection)
      }`,
    );

    // Restart with a failing CLI probe: persisted catalog must hydrate ready,
    // and saved session selection must restore on resume.
    const scope2 = records.store.scopeInstance(descriptor);
    const peer2 = fake(false, {
      persistOnPrompt: true,
      extraModels: ["gemini-4-neon"],
      extraModes: ["plan"],
    });
    peer2.setSaved(true);
    const second = fixture(
      peer2,
      legacyRecordStorage(scope2),
      cliModels(() => ({
        stdout: "",
        stderr:
          "Antigravity models probe failed (exit 1): no available models returned before timeout.",
      })),
    );
    const controller = new AbortController();
    try {
      await second.adapter.core.start(second.sink);
      const watched = await second.adapter.capabilities.catalogs!.watch(
        directory,
        () => {},
        controller.signal,
      );
      assertEquals(watched.values.models?.state, "ready");
      const ids = watched.values.models?.value?.providers.flatMap((provider) =>
        provider.models.map((model) => model.id)
      );
      assertEquals(ids, ["fixture-base", "gemini-4-neon"]);

      await second.adapter.capabilities.prompt!.prompt({
        sessionID: createdSessionID,
        mode: "normal",
        messageID: "msg-after-restart",
        selectionEdits: [],
        parts: [{ kind: "text", text: "No tool" }],
      });
      assert(
        peer2.configCalls.some((call) =>
          call.configId === "selected-model" && call.value === "gemini-4-neon"
        ),
        `Expected restored model selection, got ${
          JSON.stringify(peer2.configCalls)
        }`,
      );
      assert(
        peer2.configCalls.some((call) =>
          call.configId === "selected-mode" && call.value === "plan"
        ),
        `Expected restored mode selection, got ${
          JSON.stringify(peer2.configCalls)
        }`,
      );
    } finally {
      controller.abort();
      await second.adapter.core.stop();
    }
  } finally {
    records.close();
    await Deno.remove(dir, { recursive: true });
  }
});
