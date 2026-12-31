// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { AdapterFailure } from "../acp.ts";
import {
  configCatalog,
  directoryChoices,
  mergeCliModels,
  mergeConfigCatalog,
  mergeVariantsByModel,
  modelCatalog,
  normalizeLegacyFlatCatalog,
  parseCliModels,
  parseConfigCatalog,
  provider,
  resolveAcpSelection,
  selection,
  serializeConfigCatalog,
  splitCliModelEntry,
} from "../catalogs.ts";

Deno.test("ACP retains a retired selection while refreshing supported replacement choices", () => {
  const stale = configCatalog({
    configOptions: [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "retired-model",
      options: [],
    }],
  });
  const expected = { provider, model: "retired-model" };
  assertEquals(selection(stale).model, expected);
  assertEquals(
    selection(parseConfigCatalog(serializeConfigCatalog(stale))).model,
    expected,
  );
  const cli = parseCliModels("replacement\tReplacement\n")!;
  const refreshed = mergeCliModels(stale, cli);
  assertEquals(selection(refreshed).model, expected);
  assertEquals(modelCatalog(refreshed).items.map((item) => item.ref.model), [
    "replacement",
  ]);
  assertEquals(
    resolveAcpSelection(refreshed, {
      model: { provider, model: "replacement" },
    }).model,
    "replacement",
  );
  assertThrows(
    () => resolveAcpSelection(refreshed, { model: expected }),
    AdapterFailure,
  );
  assertEquals(
    selection(
      parseCliModels("replacement\tReplacement", "model", "retired-model"),
    ).model,
    expected,
  );
  assertEquals(
    selection(normalizeLegacyFlatCatalog({
      model: {
        configId: "model",
        selected: "retired-model",
        values: [{ id: "replacement-high", name: "Replacement (High)" }],
      },
    })).model,
    expected,
  );
});

Deno.test("directory choices strip all session selections without mutating their source", () => {
  const select = {
    configId: "x",
    selected: "session-a",
    values: [{ id: "session-a", name: "A" }],
  };
  const catalog = { model: select, mode: select, thoughtLevel: select };
  const choices = directoryChoices(catalog);
  assertEquals(selection(choices), {});
  assertEquals(choices.model?.values, select.values);
  assertEquals(choices.thoughtLevel?.selected, undefined);
  assertEquals(selection(catalog).model?.model, "session-a");
});

Deno.test("splitCliModelEntry splits effort suffixes and strips parenthetical labels", () => {
  assertEquals(
    splitCliModelEntry("gemini-4-neon-low", "Gemini 4 Neon (Low)"),
    { id: "gemini-4-neon", name: "Gemini 4 Neon", variant: "low" },
  );
  assertEquals(
    splitCliModelEntry("gemini-4-neon-medium", "Gemini 4 Neon (Medium)"),
    { id: "gemini-4-neon", name: "Gemini 4 Neon", variant: "medium" },
  );
  assertEquals(
    splitCliModelEntry("gemini-4-neon-high", "Gemini 4 Neon (High)"),
    { id: "gemini-4-neon", name: "Gemini 4 Neon", variant: "high" },
  );
  assertEquals(
    splitCliModelEntry("gemini-4-neon-xhigh", "Gemini 4 Neon (Extra)"),
    { id: "gemini-4-neon", name: "Gemini 4 Neon", variant: "xhigh" },
  );
  assertEquals(
    splitCliModelEntry("gemini-4-neon-xhigh", "Gemini 4 Neon (xhigh)"),
    { id: "gemini-4-neon", name: "Gemini 4 Neon", variant: "xhigh" },
  );
});

Deno.test("splitCliModelEntry keeps non-effort models, empty bases, and uppercase suffixes flat", () => {
  assertEquals(
    splitCliModelEntry("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  );
  assertEquals(
    splitCliModelEntry("gemini-pro-orchestrator", "Orchestrator"),
    { id: "gemini-pro-orchestrator", name: "Orchestrator" },
  );
  assertEquals(splitCliModelEntry("-high", "(High)"), {
    id: "-high",
    name: "(High)",
  });
  assertEquals(splitCliModelEntry("high", "High"), {
    id: "high",
    name: "High",
  });
  assertEquals(
    splitCliModelEntry("gemini-4-neon-HIGH", "Gemini 4 Neon (High)"),
    { id: "gemini-4-neon-HIGH", name: "Gemini 4 Neon (High)" },
  );
});

Deno.test("parseCliModels folds suffixed rows into base families with canonical variant order", () => {
  const stdout = [
    "gemini-4-neon-xhigh\tGemini 4 Neon (Extra)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
  ].join("\n");

  const catalog = parseCliModels(stdout, "model", "gemini-4-neon-high")!;
  assertEquals(catalog.model, {
    configId: "model",
    selected: "gemini-4-neon",
    values: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ],
  });
  assertEquals(catalog.variantsByModel, {
    "gemini-4-neon": ["low", "medium", "high", "xhigh"],
    "gemini-4-carbon": ["low", "high"],
  });
  assertEquals(catalog.thoughtLevel, {
    configId: "thought_level",
    selected: "high",
    values: [
      { id: "low", name: "low" },
      { id: "medium", name: "medium" },
      { id: "high", name: "high" },
      { id: "xhigh", name: "xhigh" },
    ],
  });

  // Flat-only first model omits thoughtLevel when selected is absent.
  const flatFirst = parseCliModels(
    "gemini-pro-orchestrator\tOrchestrator\ngemini-4-neon-high\tGemini 4 Neon (High)\n",
  )!;
  assertEquals(flatFirst.thoughtLevel, undefined);
  assertEquals(flatFirst.variantsByModel, {
    "gemini-4-neon": ["high"],
  });
});

Deno.test("configCatalog extracts thought_level and distinguishes observed absence from unknown", () => {
  const withThought = configCatalog({
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ],
  });
  assertEquals(withThought.thoughtLevel, {
    configId: "thought_level",
    selected: "high",
    values: [
      { id: "low", name: "Low", description: undefined },
      { id: "high", name: "High", description: undefined },
    ],
  });
  assertEquals(withThought.variantsByModel, {
    "gemini-4-neon": ["low", "high"],
  });

  const withoutThought = configCatalog({
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-pro-orchestrator",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
    ],
  });
  assertEquals(withoutThought.thoughtLevel, undefined);
  assertEquals(withoutThought.variantsByModel, {
    "gemini-pro-orchestrator": [],
  });
});

Deno.test("mergeVariantsByModel, mergeConfigCatalog, and mergeCliModels preserve observations and clear stale thoughtLevel", () => {
  assertEquals(
    mergeVariantsByModel(
      { "gemini-4-neon": ["low", "high"] },
      { "gemini-pro-orchestrator": [] },
    ),
    {
      "gemini-4-neon": ["low", "high"],
      "gemini-pro-orchestrator": [],
    },
  );
  assertEquals(
    mergeVariantsByModel(
      { "gemini-4-neon": ["low", "high"] },
      { "gemini-4-neon": [] },
    ),
    { "gemini-4-neon": [] },
  );

  const neon = configCatalog({
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "code",
        options: [{ value: "code", name: "Code" }],
      },
      {
        id: "thought_level",
        name: "Thought level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ],
  });

  // Switching to a live model without thought_level clears thoughtLevel while keeping previous model variants.
  const orchestrator = configCatalog({
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-pro-orchestrator",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
    ],
  });
  const switched = mergeConfigCatalog(neon, orchestrator);
  assertEquals(switched.model?.selected, "gemini-pro-orchestrator");
  assertEquals(switched.mode?.selected, "code");
  assertEquals(switched.thoughtLevel, undefined);
  assertEquals(switched.variantsByModel, {
    "gemini-4-neon": ["low", "high"],
    "gemini-pro-orchestrator": [],
  });

  // Mode-only update preserves existing thoughtLevel.
  const modeOnly = configCatalog({
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "plan",
        options: [
          { value: "code", name: "Code" },
          { value: "plan", name: "Plan" },
        ],
      },
    ],
  });
  const withMode = mergeConfigCatalog(neon, modeOnly);
  assertEquals(withMode.thoughtLevel?.selected, "high");
  assertEquals(withMode.mode?.selected, "plan");

  // mergeCliModels preserves live ACP observed absence [] over CLI variants while adding new CLI models.
  const cli = parseCliModels(
    [
      "gemini-pro-orchestrator-high\tOrchestrator (High)",
      "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
      "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    ].join("\n"),
  )!;
  const mergedCli = mergeCliModels(switched, cli);
  assertEquals(mergedCli.model?.selected, "gemini-pro-orchestrator");
  assertEquals(mergedCli.thoughtLevel, undefined);
  assertEquals(mergedCli.variantsByModel, {
    "gemini-pro-orchestrator": [],
    "gemini-4-carbon": ["low", "medium"],
  });
});

Deno.test("normalizeLegacyFlatCatalog and parseConfigCatalog heal stale cached flat combined IDs", () => {
  const legacyRaw = {
    model: {
      configId: "selected-model",
      selected: "gemini-4-neon-high",
      values: [
        { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (Extra)" },
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    },
    mode: {
      configId: "selected-mode",
      selected: "ode",
      values: [{ id: "ode", name: "Ode" }],
    },
  };

  const parsed = parseConfigCatalog(legacyRaw)!;
  assertEquals(parsed.model, {
    configId: "selected-model",
    selected: "gemini-4-neon",
    values: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ],
  });
  assertEquals(parsed.variantsByModel, {
    "gemini-4-neon": ["low", "high", "xhigh"],
  });
  assertEquals(parsed.thoughtLevel?.selected, "high");
  assertEquals(
    parsed.thoughtLevel?.values.map((v) => v.id),
    ["low", "high", "xhigh"],
  );

  // Round-trip serialization preserves thoughtLevel and empty observed absence arrays.
  const withAbsence = {
    ...parsed,
    variantsByModel: {
      ...parsed.variantsByModel,
      "gemini-pro-orchestrator-neon": [],
    },
  };
  const roundTripped = parseConfigCatalog(serializeConfigCatalog(withAbsence))!;
  assertEquals(roundTripped.variantsByModel, {
    "gemini-4-neon": ["low", "high", "xhigh"],
    "gemini-pro-orchestrator-neon": [],
  });
  assertEquals(normalizeLegacyFlatCatalog(roundTripped), roundTripped);
});

Deno.test("modelCatalog and selection expose per-model variants, defaultVariant, and active variant", () => {
  const catalog = {
    model: {
      configId: "model",
      selected: "gemini-4-neon",
      values: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon" },
        { id: "gemini-pro-orchestrator", name: "Orchestrator" },
        { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ],
    },
    mode: {
      configId: "mode",
      selected: "code",
      values: [{ id: "code", name: "Code" }],
    },
    thoughtLevel: {
      configId: "thought_level",
      selected: "high",
      values: [
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
      ],
    },
    variantsByModel: {
      "gemini-4-neon": ["low", "high"],
      "gemini-pro-orchestrator": [],
    },
  };

  const models = modelCatalog(catalog);
  assertEquals(models.defaultVariant, "high");
  assertEquals(models.items[0].variants, ["low", "high"]);
  assertEquals("variants" in models.items[1], false);
  assertEquals("variants" in models.items[2], false);
  assertEquals(selection(catalog), {
    agent: "code",
    model: { provider, model: "gemini-4-neon" },
    variant: "high",
  });

  // Without thoughtLevel, defaultVariant and selection.variant are omitted.
  const withoutThought = { ...catalog, thoughtLevel: undefined };
  assertEquals("defaultVariant" in modelCatalog(withoutThought), false);
  assertEquals("variant" in selection(withoutThought), false);
});

Deno.test("resolveAcpSelection handles canonical fields, compatibility splits, inherited variants, and rejections", () => {
  const config = {
    model: {
      configId: "model",
      selected: "gemini-4-neon",
      values: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon" },
        { id: "gemini-pro-orchestrator", name: "Orchestrator" },
      ],
    },
    mode: {
      configId: "mode",
      selected: "code",
      values: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }],
    },
    thoughtLevel: {
      configId: "thought_level",
      selected: "medium",
      values: [
        { id: "low", name: "Low" },
        { id: "medium", name: "Medium" },
        { id: "high", name: "High" },
      ],
    },
  };

  // Explicit mode + model + variant.
  assertEquals(
    resolveAcpSelection(
      config,
      {
        agent: "plan",
        model: { provider, model: "gemini-4-neon" },
        variant: "high",
      },
      ["agent", "model", "variant"],
    ),
    {
      mode: "plan",
      model: "gemini-4-neon",
      variant: "high",
      explicitVariant: true,
    },
  );

  // Compatibility split for legacy combined ID.
  assertEquals(
    resolveAcpSelection(
      config,
      { model: { provider, model: "gemini-4-neon-high" } },
      ["model"],
    ),
    {
      mode: undefined,
      model: "gemini-4-neon",
      variant: "high",
      explicitVariant: true,
    },
  );

  // Explicit variant overrides compatibility suffix when both are supplied.
  assertEquals(
    resolveAcpSelection(
      config,
      { model: { provider, model: "gemini-4-neon-high" }, variant: "low" },
      ["model", "variant"],
    ),
    {
      mode: undefined,
      model: "gemini-4-neon",
      variant: "low",
      explicitVariant: true,
    },
  );

  // Model-only edit inherits existing variant as non-explicit.
  assertEquals(
    resolveAcpSelection(
      config,
      {
        agent: "plan",
        model: { provider, model: "gemini-pro-orchestrator" },
        variant: "high",
      },
      ["model"],
    ),
    {
      mode: undefined,
      model: "gemini-pro-orchestrator",
      variant: "high",
      explicitVariant: false,
    },
  );

  // Empty selectionEdits skips all fields including variant.
  assertEquals(
    resolveAcpSelection(
      config,
      {
        agent: "plan",
        model: { provider, model: "gemini-pro-orchestrator" },
        variant: "high",
      },
      [],
    ),
    {
      mode: undefined,
      model: undefined,
      variant: undefined,
      explicitVariant: false,
    },
  );

  // Wrong provider or unknown model throws AdapterFailure("params", ...).
  assertThrows(
    () =>
      resolveAcpSelection(
        config,
        { model: { provider: "other", model: "gemini-4-neon" } },
        ["model"],
      ),
    AdapterFailure,
    "That ACP selection is not offered",
  );
  assertThrows(
    () =>
      resolveAcpSelection(
        config,
        { model: { provider, model: "unknown-model-high" } },
        ["model"],
      ),
    AdapterFailure,
    "That ACP selection is not offered",
  );
});
