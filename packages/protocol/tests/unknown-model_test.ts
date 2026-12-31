// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { AssistantMessage } from "../content.ts";
import { usageHeader, UsageLedger } from "../usage.ts";

Deno.test("unknown assistant models remain absent through usage snapshots and replacement accounting", () => {
  const reply: AssistantMessage = {
    id: "reply",
    sessionID: "s",
    role: "assistant",
    agent: "",
    time: { created: 1 },
    tokens: { input: 2, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: null,
    interrupted: false,
    parts: [],
  };
  const header = usageHeader(reply);
  assertEquals(header.model, undefined);
  const ledger = new UsageLedger("s", [header]);
  assertEquals(ledger.detail("reply").calls[0].model, undefined);
  assertEquals(ledger.snapshot().total.tokens.input, 2);
  assertEquals(ledger.snapshot().total.models[0].model, undefined);
  assertEquals(ledger.upsert(header).calls.upsert, []);
  ledger.upsert({ ...header, model: { provider: "test", model: "reported" } });
  assertEquals(ledger.snapshot().total.models.length, 1);
  assertEquals(ledger.snapshot().total.models[0].model, {
    provider: "test",
    model: "reported",
  });
  ledger.upsert(header);
  assertEquals(ledger.snapshot().total.models.length, 1);
  assertEquals(ledger.snapshot().total.models[0].model, undefined);
  ledger.remove(header.id);
  assertEquals(ledger.snapshot().total.models, []);
});
