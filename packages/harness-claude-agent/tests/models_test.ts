// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { listedModel, ModelCatalog, modelCatalog } from "../models.ts";
import { recordingContext } from "./fixture.ts";

const models: ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-x-1",
    displayName: "Default",
    description: "",
  },
  {
    value: "x",
    resolvedModel: "claude-x-1",
    displayName: "X",
    description: "",
    supportedEffortLevels: ["low", "high"],
  },
];
const signal = new AbortController().signal;
const demand = {
  workspace: { kind: "directory", path: "/w" },
  intent: "consumer",
  kinds: ["models"],
} as const;

Deno.test("models keep Claude Code's names and offer effort as variant", () => {
  const { items, defaults } = modelCatalog(models);
  assertEquals(items.map(({ ref, variants }) => [ref.model, variants]), [
    ["default", undefined],
    ["x", ["low", "high"]],
  ]);
  assertEquals(defaults?.[0].model.model, "default");
  assertEquals(listedModel(models, "claude-x-1").model, "x");
  assertEquals(listedModel(models, "claude-y").model, "claude-y");
});

Deno.test("the list is read once, announced, and kept for the next start", async () => {
  const { context, of } = recordingContext();
  let reads = 0;
  const catalog = new ModelCatalog(context, () => {
    reads++;
    return Promise.resolve(models);
  });
  assertEquals(
    (await catalog.watch(signal)).values.models?.state,
    "refreshing",
  );
  await catalog.demand(demand, signal);
  await catalog.demand(demand, signal);
  assertEquals(reads, 1);
  assertEquals((await catalog.watch(signal)).values.models?.state, "ready");
  assertEquals(of("status"), [{ changed: ["catalogs.directory"] }]);
  const next = new ModelCatalog(context, () => Promise.reject(new Error()));
  assertEquals((await next.watch(signal)).values.models?.state, "ready");
});

Deno.test("a list that cannot be read is unavailable, not empty", async () => {
  const { context } = recordingContext();
  const catalog = new ModelCatalog(context, () => Promise.reject(new Error()));
  await catalog.demand(demand, signal);
  assertEquals(
    (await catalog.watch(signal)).values.models?.state,
    "unavailable",
  );
});
