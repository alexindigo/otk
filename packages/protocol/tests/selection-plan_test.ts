// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4, rule 2 and addendum 5, item 2: one selection resolver; a switch
// happens only when an edit changes the session's applied selection.
import { assertEquals } from "@std/assert";
import {
  type AppliedSelection,
  editedFields,
  plannedSelection,
  planSelection,
  type SelectionField,
  type SelectionRequest,
  selectionSwitches,
} from "../selection-plan.ts";

const high: AppliedSelection = {
  agent: "build",
  model: { provider: "openai", model: "gpt-6.1-sol" },
  variant: "high",
};

Deno.test("2.275: an omitted effort on the same model keeps the applied variant", () => {
  // The captured payload from the incident: same agent and model, no variant.
  const request: SelectionRequest = {
    agent: "build",
    model: { provider: "openai", model: "gpt-6.1-sol" },
  };
  const plan = planSelection(high, request);
  assertEquals(plan, { variant: { kind: "keep" } });
  assertEquals(selectionSwitches(high, plannedSelection(high, plan)), {
    agent: false,
    model: false,
  });
  // The same with recorded edits: equal fields and no reset change nothing.
  assertEquals(planSelection(high, { ...request, selectionEdits: [] }), {
    variant: { kind: "keep" },
  });
});

Deno.test("explicit Default, a variant-only change and an agent or model change are real changes", () => {
  const same = { provider: "openai", model: "gpt-6.1-sol" };
  assertEquals(
    planSelection(high, { model: same, selectionEdits: ["variant"] }),
    { variant: { kind: "default" }, defaultsFrom: "build" },
  );
  assertEquals(
    planSelection(high, {
      model: same,
      variant: "low",
      selectionEdits: ["variant"],
    }),
    { variant: { kind: "set", value: "low" } },
  );
  assertEquals(
    planSelection(high, { agent: "plan", selectionEdits: ["agent"] }),
    { agent: "plan", variant: { kind: "keep" } },
  );
  const other = { provider: "anthropic", model: "claude" };
  assertEquals(
    planSelection(high, { model: other, selectionEdits: ["model"] }),
    { model: other, variant: { kind: "default" }, defaultsFrom: "build" },
  );
  assertEquals(
    planSelection(high, {
      model: other,
      variant: "max",
      selectionEdits: ["model"],
    }),
    { model: other, variant: { kind: "set", value: "max" } },
  );
});

Deno.test("a new agent with its captured model takes that agent's default variant", () => {
  assertEquals(
    planSelection(high, {
      agent: "reviewer",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    }),
    {
      agent: "reviewer",
      variant: { kind: "default" },
      defaultsFrom: "reviewer",
    },
  );
  // Without a captured model, only the agent changes.
  assertEquals(planSelection(high, { agent: "reviewer" }), {
    agent: "reviewer",
    variant: { kind: "keep" },
  });
});

Deno.test("an edited variant on a session with no applied model selects the captured one", () => {
  const model = { provider: "fake2", model: "scripted" };
  assertEquals(
    planSelection({ agent: "reviewer" }, {
      agent: "reviewer",
      model,
      selectionEdits: ["variant"],
    }),
    { model, variant: { kind: "default" }, defaultsFrom: "reviewer" },
  );
});

Deno.test("a fully specified equal tuple is no change", () => {
  const plan = planSelection(high, {
    ...high,
    selectionEdits: ["agent", "model", "variant"],
  });
  assertEquals(plan, { variant: { kind: "set", value: "high" } });
  assertEquals(selectionSwitches(high, plannedSelection(high, plan)), {
    agent: false,
    model: false,
  });
});

Deno.test("a recorded mask is authoritative, a reset field is an edit, an omitted one keeps", () => {
  assertEquals([...editedFields({ agent: "a" })], ["agent"]);
  assertEquals([...editedFields({ variant: "x" })], ["variant"]);
  assertEquals([...editedFields({})], []);
  assertEquals([...editedFields({ agent: "a", selectionEdits: [] })], []);
  assertEquals([...editedFields({ selectionEdits: ["variant"] })], [
    "variant",
  ]);
});

/** A small deterministic generator: the same cases on every run. */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const pick = <T>(values: readonly T[]): T =>
    values[Math.floor(next() * values.length)];
  return { next, pick };
}

const agents = [undefined, "build", "plan"] as const;
const models = [
  undefined,
  { provider: "openai", model: "gpt-6.1-sol" },
  { provider: "anthropic", model: "claude" },
] as const;
const variants = [undefined, "high", "low"] as const;
const fields: readonly SelectionField[] = ["agent", "model", "variant"];

Deno.test("property: a switch happens only when an edit changes the applied tuple", () => {
  const g = generator(2275);
  for (let n = 0; n < 4000; n++) {
    const applied: AppliedSelection = {
      ...(g.pick(agents) ? { agent: g.pick(agents.slice(1)) } : {}),
      ...(g.pick(models) ? { model: { ...g.pick(models.slice(1))! } } : {}),
      ...(g.pick(variants) ? { variant: g.pick(variants.slice(1)) } : {}),
    };
    const edits = fields.filter(() => g.next() < 0.5);
    const request: SelectionRequest = {
      agent: g.pick(agents),
      model: g.pick(models),
      variant: g.pick(variants),
      ...(g.next() < 0.2 ? {} : { selectionEdits: edits }),
    };
    const resolvedDefault = g.pick(variants);
    const plan = planSelection(applied, request);
    const target = plannedSelection(applied, plan, resolvedDefault);
    const switches = selectionSwitches(applied, target);
    const edited = editedFields(request);
    const label = JSON.stringify({ applied, request, resolvedDefault, plan });
    // An empty request asks for nothing: never a switch.
    if (!edited.size) {
      assertEquals(switches, { agent: false, model: false }, label);
      continue;
    }
    // The agent switches exactly when an edited agent differs.
    assertEquals(
      switches.agent,
      edited.has("agent") && request.agent !== undefined &&
        request.agent !== applied.agent,
      label,
    );
    // A model switch needs an edited model that differs, or an edited
    // variant (or the new model's variant) that resolves to another value.
    const modelEdit = request.model !== undefined &&
      (edited.has("model") ||
        edited.has("variant") && applied.model === undefined) &&
      (request.model.provider !== applied.model?.provider ||
        request.model.model !== applied.model?.model);
    const agentEdit = edited.has("agent") && request.agent !== undefined &&
      request.agent !== applied.agent;
    const variantTarget = edited.has("variant") || modelEdit ||
        agentEdit && request.model !== undefined
      ? request.variant ?? resolvedDefault
      : applied.variant;
    const expected = (modelEdit ||
      (variantTarget ?? "default") !== (applied.variant ?? "default")) &&
      (modelEdit || applied.model !== undefined);
    assertEquals(switches.model, expected, label);
    // An unchanged tuple never switches, whatever the edits say.
    if (
      target.agent === applied.agent &&
      target.model?.provider === applied.model?.provider &&
      target.model?.model === applied.model?.model &&
      target.variant === applied.variant
    ) assertEquals(switches, { agent: false, model: false }, label);
  }
});

Deno.test("2.345: a recorded edit mask is authoritative, so captured context never switches", () => {
  const other = { provider: "second", model: "other" };
  const captured: SelectionRequest = {
    agent: "plan",
    model: other,
    variant: "low",
    selectionEdits: [],
  };
  assertEquals([...editedFields(captured)], []);
  const plan = planSelection(high, captured);
  assertEquals(plan, { variant: { kind: "keep" } });
  assertEquals(selectionSwitches(high, plannedSelection(high, plan)), {
    agent: false,
    model: false,
  });
  const modelOnly = { ...captured, selectionEdits: ["model"] as const };
  assertEquals([...editedFields(modelOnly)], ["model"]);
  assertEquals(planSelection(high, modelOnly), {
    model: other,
    variant: { kind: "set", value: "low" },
  });
});
