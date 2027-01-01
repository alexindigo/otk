// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { ModelCatalog, ModelRef } from "@otk/protocol";
import {
  appliedSessionSelection,
  chooseAgent,
  chooseModel,
  chooseVariant,
  clearDraft,
  createDrafts,
  effectiveSelection,
  emptyDraft,
  mergeRehomedSelection,
  type PromptSelectionContext,
  resolveSessionSelectionContext,
  shouldUseCatalogDefault,
} from "../mod.ts";

const first: ModelRef = { provider: "one", model: "shared" };

Deno.test("promotion merges captured choices and their edit mask as one input", () => {
  const captured = {
    model: { provider: "default", model: "mistral" },
    variant: "high",
    selectionEdits: ["variant"] as const,
  };
  const agent = "review";
  assertEquals(
    mergeRehomedSelection(captured, {
      agent,
      model: first,
      variant: undefined,
    }),
    {
      agent,
      model: first,
      variant: undefined,
      selectionEdits: ["variant", "agent", "model"],
    },
  );
  assertEquals(mergeRehomedSelection(captured, {}), captured);
  assertEquals(
    mergeRehomedSelection({ model: first }, { variant: "high" }),
    { model: first, variant: "high" },
  );
  assertEquals(captured.selectionEdits, ["variant"]);
});

Deno.test("empty history restores the native selection and the live selection takes precedence over prompt facts", () => {
  const native = { agent: "build", model: first, variant: "high" };
  assertEquals(resolveSessionSelectionContext(undefined, native), native);
  assertEquals(
    resolveSessionSelectionContext({ agent: "review" }, native),
    native,
  );
  assertEquals(
    resolveSessionSelectionContext({ agent: "review" }, {
      model: first,
      variant: "high",
    }),
    { ...native, agent: "review" },
  );
  assertEquals(resolveSessionSelectionContext(undefined, undefined), undefined);
});

Deno.test("agent display names never replace native selection identities", () => {
  const context: PromptSelectionContext = {
    agents: [{ id: "build", name: "Build" }, {
      id: "review",
      name: "Friendly reviewer",
      model: first,
    }],
  };
  const selected = effectiveSelection(emptyDraft(), context);
  assertEquals(selected.agent.value, "build");
  assertEquals(selected.input.agent, "build");
  assertEquals(chooseAgent(emptyDraft(), "review", context).agent, "review");
  assertEquals(chooseAgent(emptyDraft(), "review", context).model, first);
});
Deno.test("applied model defaults and reported default variants remain display/submission authority", () => {
  const reported: ModelCatalog = {
    defaultState: "applied",
    default: first,
    defaultVariant: "high",
    providers: [{
      id: "one",
      name: "One",
      models: [{
        id: "shared",
        name: "Shared",
        variants: ["high"],
        status: "active",
        free: null,
      }],
    }],
  };
  const selected = effectiveSelection(emptyDraft(), {
    agents: [],
    catalog: reported,
  });
  assertEquals(selected.model.value, first);
  assertEquals(selected.input.model, first);
  assertEquals(selected.variant.value, "high");
  assertEquals(selected.input.variant, "high");
  const invalid = effectiveSelection(emptyDraft(), {
    agents: [],
    catalog: { ...reported, defaultVariant: "unavailable" },
  });
  assertEquals(invalid.input.variant, undefined);
});
const second: ModelRef = { provider: "two", model: "shared" };
const plain: ModelRef = { provider: "two", model: "plain" };
const catalog: ModelCatalog = {
  defaultState: "configured",
  providers: [
    {
      id: "one",
      name: "First provider",
      models: [{
        id: "shared",
        name: "First model",
        variants: ["low", "high"],
        status: "active",
        free: false,
      }],
    },
    {
      id: "two",
      name: "Second provider",
      models: [
        {
          id: "shared",
          name: "Second model",
          variants: ["medium", "high"],
          status: "active",
          free: false,
        },
        {
          id: "plain",
          name: "Plain model",
          variants: [],
          status: "beta",
          free: false,
        },
      ],
    },
  ],
  default: plain,
};
const context: PromptSelectionContext = {
  agents: [
    { name: "build", color: "#aabbcc", model: first, variant: "low" },
    { name: "plan", model: second, variant: "medium" },
    { name: "review" },
  ],
  catalog,
};

Deno.test("a pending session selection keeps catalog defaults out of the composer and submission", () => {
  const waiting = {
    ...context,
    context: resolveSessionSelectionContext(undefined, undefined, true),
  };
  const unresolved = effectiveSelection(emptyDraft(), waiting);
  assertEquals(unresolved.agent.value, undefined);
  assertEquals(unresolved.agent.source, "absent");
  assertEquals(unresolved.input.agent, undefined);
  assertEquals(unresolved.model.name, "Loading session model");
  assertEquals(unresolved.input.model, undefined);
  assertEquals(
    effectiveSelection(emptyDraft(), { ...waiting, agents: [] }).model.value,
    undefined,
  );
  const explicit = effectiveSelection(
    { ...emptyDraft(), agent: "plan", model: second, variant: "high" },
    waiting,
  );
  assertEquals(explicit.agent.value, "plan");
  assertEquals(explicit.agent.source, "explicit");
  assertEquals(explicit.input.agent, "plan");
  assertEquals(explicit.model.name, "Second model");
  assertEquals(explicit.input.model, second);
  assertEquals(explicit.input.variant, "high");

  const settled = effectiveSelection(emptyDraft(), {
    agents: [],
    catalog,
    context: resolveSessionSelectionContext(undefined, {}),
  });
  assertEquals(settled.input.model, plain);
});

Deno.test("2.453b: shouldUseCatalogDefault gates catalog/agent defaults while pending", () => {
  assertEquals(shouldUseCatalogDefault(true), false);
  assertEquals(shouldUseCatalogDefault(false), true);
  assertEquals(shouldUseCatalogDefault(undefined), true);
  const waiting = {
    ...context,
    context: resolveSessionSelectionContext(undefined, undefined, true),
  };
  const pendingSelection = effectiveSelection(emptyDraft(), waiting);
  assertEquals(pendingSelection.agent.value, undefined);
  assertEquals(pendingSelection.agent.name, undefined);
  assertEquals(pendingSelection.agent.source, "absent");
  const settledSelection = effectiveSelection(emptyDraft(), {
    ...context,
    context: resolveSessionSelectionContext(undefined, {}),
  });
  assertEquals(settledSelection.agent.value, "build");
  assertEquals(settledSelection.agent.source, "configured");
});

Deno.test("provider display identity comes from one catalog projection across every selection source", () => {
  const cases = [
    {
      source: "explicit",
      draft: { ...emptyDraft(), model: first },
      input: { agents: [] },
    },
    {
      source: "restored",
      draft: emptyDraft(),
      input: { agents: [], context: { model: first } },
    },
    {
      source: "configured",
      draft: emptyDraft(),
      input: { agents: [{ name: "build", model: first }] },
    },
    { source: "default", draft: emptyDraft(), input: { agents: [] } },
  ];
  for (const { source, draft, input } of cases) {
    for (const name of ["Human provider name", ""]) {
      const selected = effectiveSelection(draft, {
        ...input,
        catalog: {
          default: first,
          defaultState: "configured",
          providers: [{ ...catalog.providers[0], name }],
        },
      });
      assertEquals(selected.model.source, source);
      assertEquals(selected.model.providerName, name, source);
      assertEquals(selected.model.name, "First model");
      assertEquals(selected.input.model, first);
    }
    const missing = effectiveSelection(draft, {
      ...input,
      catalog: { default: first, providers: [], defaultState: "configured" },
    });
    assertEquals(missing.model.providerName, first.provider, source);
    const missingModel = effectiveSelection(draft, {
      ...input,
      catalog: {
        default: first,
        defaultState: "configured",
        providers: [{
          id: first.provider,
          name: "Human provider name",
          models: [],
        }],
      },
    });
    assertEquals(
      missingModel.model.providerName,
      "Human provider name",
      source,
    );
  }
});

Deno.test("selection resolves explicit, restored, agent-configured, catalog-default and absent choices in order", () => {
  const restored = {
    ...context,
    context: { agent: "plan", model: second, variant: "medium" },
  };
  const draft = {
    ...emptyDraft(),
    agent: "build",
    model: first,
    variant: "high",
  };
  const before = structuredClone({ draft, restored });
  const explicit = effectiveSelection(draft, restored);
  assertEquals(explicit.agent, {
    value: "build",
    name: "build",
    source: "explicit",
    userChosen: true,
    color: "#aabbcc",
  });
  assertEquals(explicit.model, {
    value: first,
    source: "explicit",
    userChosen: true,
    name: "First model",
    providerName: "First provider",
    variants: ["low", "high"],
    unavailable: false,
  });
  assertEquals(explicit.variant, {
    value: "high",
    source: "explicit",
    userChosen: true,
  });
  const fromMessage = effectiveSelection(emptyDraft(), restored);
  assertEquals(fromMessage.agent.value, "plan");
  assertEquals(fromMessage.agent.source, "restored");
  assertEquals(fromMessage.model.value, second);
  assertEquals(fromMessage.model.source, "restored");
  assertEquals(fromMessage.variant, {
    value: "medium",
    source: "restored",
    userChosen: true,
  });
  const configured = effectiveSelection(emptyDraft(), context);
  assertEquals(configured.agent.source, "configured");
  assertEquals(configured.agent.value, "build");
  assertEquals(configured.model.source, "configured");
  assertEquals(configured.model.value, first);
  assertEquals(configured.variant, {
    value: "low",
    source: "configured",
    userChosen: false,
  });
  const fallback = effectiveSelection(
    { ...emptyDraft(), agent: "review" },
    context,
  );
  assertEquals(fallback.model.source, "default");
  assertEquals(fallback.model.value, plain);
  assertEquals(fallback.variant, { source: "absent", userChosen: false });
  const absent = effectiveSelection(emptyDraft(), { agents: [] });
  assertEquals(absent.agent, {
    source: "absent",
    userChosen: false,
    name: undefined,
    color: undefined,
  });
  assertEquals(absent.model, {
    source: "absent",
    userChosen: false,
    name: undefined,
    providerName: undefined,
    variants: [],
    unavailable: false,
  });
  assertEquals(absent.variant, { source: "absent", userChosen: false });
  assertEquals({ draft, restored }, before);
});

Deno.test("selection resolves fields independently without overwriting explicit or restored model choices", () => {
  const input = {
    ...context,
    context: { agent: "plan", model: first, variant: "high" },
  };
  const draft = { ...emptyDraft(), agent: "review" };
  const result = effectiveSelection(draft, input);
  assertEquals(result.agent.value, "review");
  assertEquals(result.model, {
    value: first,
    source: "restored",
    userChosen: true,
    name: "First model",
    providerName: "First provider",
    variants: ["low", "high"],
    unavailable: false,
  });
  assertEquals(result.variant, {
    value: "high",
    source: "restored",
    userChosen: true,
  });
  assertEquals(
    effectiveSelection({ ...draft, model: second }, input).model.value,
    second,
  );
  assertEquals(
    effectiveSelection({ ...emptyDraft(), agent: "missing" }, context).agent
      .value,
    "missing",
  );
});

Deno.test("invalid variants omit input and project only the matching native agent default", () => {
  for (const variant of ["unknown", "medium", ""]) {
    assertEquals(
      effectiveSelection({ ...emptyDraft(), variant }, context).variant,
      { value: "low", source: "configured", userChosen: false },
    );
  }
  assertEquals(
    effectiveSelection(emptyDraft(), {
      ...context,
      context: { model: first, variant: "unknown" },
    }).variant,
    { value: "low", source: "configured", userChosen: false },
  );
  assertEquals(
    effectiveSelection(emptyDraft(), {
      ...context,
      agents: [{ name: "build", model: plain, variant: "high" }],
    }).variant,
    { source: "absent", userChosen: false },
  );
  assertEquals(
    effectiveSelection(
      { ...emptyDraft(), model: plain, variant: "high" },
      context,
    ).variant,
    { source: "absent", userChosen: false },
  );
});

Deno.test("unavailable explicit and restored models retain identity and display fallbacks without substitution", () => {
  const missing = { provider: "offline", model: "retired/model" };
  for (
    const result of [
      effectiveSelection(
        { ...emptyDraft(), model: missing, variant: "high" },
        context,
      ),
      effectiveSelection(emptyDraft(), {
        ...context,
        context: { model: missing, variant: "high" },
      }),
    ]
  ) {
    assertEquals(result.model.value, missing);
    assertEquals(result.model.unavailable, true);
    assertEquals(result.model.name, "retired/model");
    assertEquals(result.model.providerName, "offline");
    assertEquals(result.model.variants, []);
    assertEquals(result.variant, { source: "absent", userChosen: false });
  }
  const missingInProvider = effectiveSelection({
    ...emptyDraft(),
    model: { provider: "one", model: "missing" },
  }, context);
  assertEquals(missingInProvider.model.providerName, "First provider");
  assertEquals(missingInProvider.model.unavailable, true);
  const loading = effectiveSelection({ ...emptyDraft(), model: first }, {
    agents: [],
  });
  assertEquals(loading.model.value, first);
  assertEquals(loading.model.unavailable, false);
});

Deno.test("model availability is unknown without a catalog and unavailable only after negative catalog membership", () => {
  for (const explicit of [false, true]) {
    const draft = explicit ? { ...emptyDraft(), model: first } : emptyDraft();
    const input = {
      agents: [],
      context: explicit ? undefined : { model: first },
    };
    for (
      const catalog of [undefined, {
        providers: [],
        defaultState: "unknown" as const,
      }]
    ) {
      const result = effectiveSelection(draft, { ...input, catalog });
      assertEquals(result.model.value, first);
      assertEquals(result.model.unavailable, catalog !== undefined);
    }
    assertEquals(
      effectiveSelection(draft, { ...input, catalog }).model.unavailable,
      false,
    );
  }
});

Deno.test("agent intent applies configured model and variant while unconfigured agents retain draft choices", () => {
  const draft = {
    ...emptyDraft(),
    input: "Keep text",
    model: first,
    variant: "high",
  };
  const picked = chooseAgent(draft, "plan", context);
  assertEquals(picked, {
    ...draft,
    agent: "plan",
    model: second,
    variant: "medium",
  });
  assertEquals(effectiveSelection(picked, context).model.source, "explicit");
  assertEquals(chooseAgent(picked, "review", context), {
    ...picked,
    agent: "review",
  });
  assertStrictEquals(chooseAgent(draft, "unknown", context), draft);
  assertEquals(draft.model, first);
  assertEquals(draft.variant, "high");
  const modelOnly = { ...context, agents: [{ name: "plain", model: plain }] };
  const changed = chooseAgent(draft, "plain", modelOnly);
  assertEquals(changed.model, plain);
  assertEquals(changed.variant, undefined);
  assertEquals(effectiveSelection(changed, modelOnly).variant, {
    value: undefined,
    source: "explicit",
    userChosen: true,
  });
  const variantOnly = {
    ...context,
    agents: [{ name: "effort", variant: "low" }],
  };
  assertEquals(chooseAgent(draft, "effort", variantOnly).variant, "low");
  const invalid = {
    ...context,
    agents: [{ name: "bad", model: plain, variant: "low" }],
  };
  const invalidChoice = chooseAgent(draft, "bad", invalid);
  assertEquals(invalidChoice.variant, "low");
  assertEquals(effectiveSelection(invalidChoice, invalid).variant, {
    source: "absent",
    userChosen: false,
  });
  // Agent metadata is retained even before catalog loading; resolution validates it.
  const loading = { agents: context.agents };
  const pending = chooseAgent(draft, "plan", loading);
  assertEquals(pending.model, second);
  assertEquals(pending.variant, "medium");
  assertEquals(effectiveSelection(pending, loading).variant, {
    value: "medium",
    source: "explicit",
    userChosen: true,
  });
  assertEquals(effectiveSelection(pending, context).variant.value, "medium");
});

Deno.test("unknown catalog preserves explicit and restored variants until loaded negative membership, and model choice does not erase unknown variants", () => {
  for (const explicit of [true, false]) {
    const draft = explicit
      ? { ...emptyDraft(), model: first, variant: "high" }
      : emptyDraft();
    const unknown = {
      agents: [],
      context: explicit ? undefined : { model: first, variant: "high" },
    };
    const selection = effectiveSelection(draft, unknown);
    assertEquals(selection.variant.value, "high");
    assertEquals(selection.input.variant, "high");
    assertEquals(
      effectiveSelection(draft, {
        ...unknown,
        catalog: { providers: [], defaultState: "unknown" },
      })
        .variant,
      { source: "absent", userChosen: false },
    );
  }
  const choice = chooseModel({ ...emptyDraft(), variant: "high" }, second, {
    agents: [],
  });
  assertEquals(choice.variant, "high");
  assertEquals(
    effectiveSelection(choice, { agents: [] }).input.variant,
    "high",
  );
  const shell = effectiveSelection({ ...choice, mode: "shell" }, {
    agents: [],
    catalog,
  });
  assertEquals(shell.applies.variant, false);
  assertEquals(Object.hasOwn(shell.input, "variant"), false);
  assertEquals(shell.input.model, second);
});

Deno.test("model intent keeps advertised explicit variants and clears unsupported variants across provider identity", () => {
  const draft = { ...emptyDraft(), model: first, variant: "low" };
  const input = { ...context, context: { variant: "high" } };
  const changed = chooseModel(draft, second, input);
  assertEquals(changed.model, second);
  assertEquals(changed.variant, undefined);
  assertEquals(effectiveSelection(changed, input).variant, {
    value: undefined,
    source: "explicit",
    userChosen: true,
  });
  assertEquals(
    chooseModel({ ...draft, variant: "high" }, second, context).variant,
    "high",
  );
  assertEquals(chooseModel(draft, plain, context).variant, undefined);
  assertEquals(
    chooseModel(draft, { provider: "offline", model: "missing" }, context)
      .variant,
    undefined,
  );
  assertEquals(draft.variant, "low");
  const unset = chooseModel(emptyDraft(), second, context);
  assertEquals(Object.hasOwn(unset, "variant"), false);
});
Deno.test("model intent cannot resurrect a restored variant after selecting a variantless model", () => {
  const input = { ...context, context: { model: first, variant: "high" } };
  const noVariants = chooseModel(emptyDraft(), plain, input);
  assertEquals(Object.hasOwn(noVariants, "variant"), true);
  const back = chooseModel(noVariants, first, input);
  assertEquals(effectiveSelection(back, input).variantChoice, undefined);
});

Deno.test("variant intent accepts advertised values and Default suppresses restore while projecting native configuration", () => {
  const draft = emptyDraft();
  assertStrictEquals(chooseVariant(draft, "medium", context), draft);
  const high = chooseVariant(draft, "high", context);
  assertEquals(effectiveSelection(high, context).variant, {
    value: "high",
    source: "explicit",
    userChosen: true,
  });
  const cleared = chooseVariant(high, undefined, context);
  assertEquals(
    effectiveSelection(cleared, { ...context, context: { variant: "high" } })
      .variant,
    { value: "low", source: "configured", userChosen: false },
  );
  assertEquals(effectiveSelection(cleared, context).variant, {
    value: "low",
    source: "configured",
    userChosen: false,
  });
  assertEquals(
    effectiveSelection(chooseModel(cleared, second, context), context).variant,
    { value: undefined, source: "explicit", userChosen: true },
  );
  assertStrictEquals(
    chooseVariant({ ...draft, model: plain }, "high", context).model,
    plain,
  );
  const restored = { ...context, context: { model: second } };
  assertEquals(chooseVariant(draft, "medium", restored).variant, "medium");
});

Deno.test("draft choices stay server/session keyed across content clearing, reopen and a late send", () => {
  const drafts = createDrafts();
  const a = drafts.writer("one/session"), b = drafts.writer("two/session");
  const submitted = a(
    chooseAgent(
      { ...emptyDraft(), input: "Send me", editor: { text: "editing" } },
      "plan",
      context,
    ),
  );
  b(chooseVariant(
    { ...emptyDraft(), input: "Other server" },
    undefined,
    context,
  ));
  a((current) => current === submitted ? clearDraft(current) : current);
  const reopened = drafts.get("one/session");
  assertEquals(reopened.input, "");
  assertEquals(reopened.chips, []);
  assertEquals(reopened.editor, undefined);
  assertEquals(effectiveSelection(reopened, context).model.value, second);
  assertEquals(effectiveSelection(reopened, context).variant.value, "medium");
  assertEquals(
    effectiveSelection(clearDraft(b((current) => current)), context).variant,
    { value: "low", source: "configured", userChosen: false },
  );
  assertEquals(Object.hasOwn(clearDraft(emptyDraft()), "variant"), false);
  const newer = a((current) =>
    chooseModel({ ...current, input: "New edit" }, first, context)
  );
  a((current) => current === submitted ? clearDraft(current) : current);
  assertStrictEquals(drafts.get("one/session"), newer);
  assertEquals(drafts.get("two/session").input, "Other server");
  assertEquals(drafts.get("one/another-session"), emptyDraft());
});

Deno.test("2.345: the live session selection outranks a historical prompt annotation", () => {
  const opus = { provider: "history-provider", model: "historical" };
  const neon = { provider: "live-provider", model: "live" };
  // The promoted prompt carries the only surviving switch row's model; the
  // native session already runs Neon with its Default variant.
  const history = { id: "msg_b", agent: "plan", model: opus, variant: "max" };
  const live = { agent: undefined, model: neon, variant: undefined };
  assertEquals(appliedSessionSelection(history, live), {
    agent: "plan",
    model: neon,
    variant: undefined,
  });
  assertEquals(resolveSessionSelectionContext(history, live)?.model, neon);
  // A live agent is the agent native applies next.
  assertEquals(
    appliedSessionSelection(history, { ...live, agent: "build" })?.agent,
    "build",
  );
  // Model and variant share one source: an old variant never joins a new
  // model, and the same model may keep a variant the session did not report.
  assertEquals(
    appliedSessionSelection({ ...history, model: neon }, live)?.variant,
    "max",
  );
  assertEquals(
    appliedSessionSelection(history, { model: neon, variant: "low" }),
    { agent: "plan", model: neon, variant: "low" },
  );
  // Without a live model (V1 reports none) history supplies the tuple.
  assertEquals(appliedSessionSelection(history, {}), {
    agent: "plan",
    model: opus,
    variant: "max",
  });
  assertStrictEquals(appliedSessionSelection(history, undefined), history);
  assertEquals(appliedSessionSelection(undefined, undefined), undefined);
  // The admitted overlay still rides on the live selection.
  const admitted = { model: opus };
  assertEquals(
    resolveSessionSelectionContext(history, live, false, admitted),
    {
      agent: "plan",
      model: neon,
      variant: undefined,
      admittedSelection: admitted,
    },
  );
});
