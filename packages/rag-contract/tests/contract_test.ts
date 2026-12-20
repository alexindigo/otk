// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { type RagAdapter, RagError } from "../mod.ts";

Deno.test("RAG adapters can offer read-only retrieval without Ask", async () => {
  const adapter: RagAdapter = {
    id: "sample",
    label: "Sample",
    status: () =>
      Promise.resolve({
        state: "available",
        capabilities: {
          sessions: false,
          notes: true,
          documents: false,
          logs: false,
          projectScope: false,
          ask: false,
        },
      }),
    search: () => Promise.resolve({ hits: [], issues: [] }),
    read: () =>
      Promise.resolve({
        title: "A note",
        kind: "note",
        blocks: [{ text: "Plain text" }],
      }),
  };
  assertEquals((await adapter.status()).capabilities.ask, false);
  assertEquals(await adapter.search({ query: "note" }), {
    hits: [],
    issues: [],
  });
  assertEquals((await adapter.read({ ref: "opaque" })).blocks, [
    { text: "Plain text" },
  ]);
  assertEquals(adapter.ask, undefined);
});

Deno.test("RagError retains its typed code and human-readable detail", () => {
  const error = new RagError("busy", "Try again");
  assert(error instanceof Error);
  assertEquals(error.code, "busy");
  assertEquals(error.message, "Try again");
});
