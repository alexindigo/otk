// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { Catalogs, modelFacts, withModel } from "../catalogs.ts";
import type { ObjectValue } from "../values.ts";
import { call } from "./fixture.ts";

const { signal } = call;
const row = (model: string, extra: ObjectValue = {}) => ({
  id: model,
  model,
  displayName: model.toUpperCase(),
  hidden: false,
  isDefault: false,
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: [
    { reasoningEffort: "low" },
    { reasoningEffort: "high" },
  ],
  ...extra,
});
const fact = (model: string, provider = "openai") => ({
  ref: { provider, model },
  name: model.toUpperCase(),
  providerName: "OpenAI",
  status: "active",
  variants: ["low", "high"],
});

function catalogs(config: ObjectValue = {}) {
  const reads: [string, ObjectValue][] = [];
  let broken = false;
  const catalogs = new Catalogs((method, params) => {
    reads.push([method, params]);
    if (broken) return Promise.reject(new Error("gone"));
    switch (method) {
      case "config/read":
        return Promise.resolve({ config });
      case "modelProvider/list":
        return Promise.resolve({ data: [{ id: "openai", name: "OpenAI" }] });
      default:
        return Promise.resolve(
          params.cursor
            ? { data: [row("b", { isDefault: true })], nextCursor: null }
            : { data: [row("a"), row("h", { hidden: true })], nextCursor: "2" },
        );
    }
  });
  return {
    catalogs,
    reads,
    count: (method: string) => reads.filter(([name]) => name === method).length,
    fail: (value: boolean) => broken = value,
  };
}

Deno.test("models carry their reasoning efforts as variants", () => {
  assertEquals(
    modelFacts("openai", "OpenAI", [row("a", { isDefault: true })]),
    { items: [fact("a")], preferred: { model: "a", effort: "low" } },
  );
});

Deno.test("a model that Codex does not list is offered first", () => {
  const model = { provider: "openai", model: "mine" };
  assertEquals(withModel([fact("a")], { model }), [
    { ref: model, name: "mine", providerName: "OpenAI" },
    fact("a"),
  ]);
  assertEquals(withModel([fact("a")], { model: { model: "a" } }), [fact("a")]);
  assertEquals(withModel([fact("a")], {}), [fact("a")]);
});

Deno.test("a directory uses its own configuration, else Codex's default", async () => {
  const plain = catalogs();
  assertEquals(await plain.catalogs.directory("/w", signal), {
    items: [fact("a"), fact("b")],
    defaults: [{ model: { provider: "openai", model: "b" } }],
    defaultState: "applied",
    defaultVariant: "low",
  });
  assertEquals(plain.reads[0], [
    "config/read",
    { excludeOrigins: true, cwd: "/w" },
  ]);
  const named = catalogs({ model: "a", model_reasoning_effort: "high" });
  const result = await named.catalogs.directory("/w", signal);
  assertEquals([
    result.defaults?.[0].model.model,
    result.defaultState,
    result.defaultVariant,
  ], ["a", "configured", "high"]);
});

Deno.test("a session keeps its provider and selection", async () => {
  const { catalogs: port, reads } = catalogs();
  const model = { provider: "gateway", model: "mine" };
  const result = await port.session({ model, variant: "high" }, signal);
  assertEquals([
    result.items[0].ref,
    result.defaults,
    result.defaultVariant,
  ], [model, [{ model }], "high"]);
  assertEquals(
    reads.find(([method]) => method === "model/list")?.[1].modelProvider,
    "gateway",
  );
});

Deno.test("models are read once until the account or child changes", async () => {
  const f = catalogs();
  await Promise.all([
    f.catalogs.directory("/a", signal),
    f.catalogs.directory("/b", signal),
  ]);
  assertEquals(f.count("model/list"), 2);
  f.catalogs.forget();
  await f.catalogs.directory("/a", signal);
  assertEquals(f.count("model/list"), 4);
});

Deno.test("one caller giving up does not fail the others", async () => {
  const f = catalogs(), caller = new AbortController();
  const given = f.catalogs.session({}, caller.signal);
  const kept = f.catalogs.session({}, signal);
  caller.abort();
  await assertRejects(() => given);
  assertEquals((await kept).items.length, 2);
});

Deno.test("an unreadable catalog is unavailable, not empty, and is read again", async () => {
  const f = catalogs();
  f.fail(true);
  assertEquals((await f.catalogs.watch("/w", signal)).values.models, {
    state: "unavailable",
  });
  f.fail(false);
  assertEquals(
    (await f.catalogs.watch("/w", signal)).values.models?.state,
    "ready",
  );
});
