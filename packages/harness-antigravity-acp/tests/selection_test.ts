// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import type { PromptSendInput, Storage } from "@otk/contract";
import { decodeStorageRecord, object } from "../acp.ts";
import { AntigravityAdapter } from "../adapter.ts";
import { AcpError } from "../rpc.ts";
import { ModeSelection, restoreSelection, sessionMode } from "../selection.ts";
import {
  call,
  scriptedAgent,
  scriptedHarness,
  scriptedID,
} from "./agent-script.ts";
import { directory, nativeConfig } from "./fixture.ts";

const input: PromptSendInput = {
  id: scriptedID,
  correlation: "selection",
  parts: [{ kind: "text", text: "Check the selected model" }],
};
const key = `sessions.selection/${scriptedID}`;
const chosen = { mode: "plan", model: "alternate", variant: "high" };
const fact = {
  agent: "plan",
  model: { provider: "antigravity", model: "alternate" },
  variant: "high",
};

function selectionAgent(
  hasAlternate = true,
  refused?: ReadonlySet<string>,
) {
  let mode = "ode", model = "fixture-base", variant = "low";
  function catalog() {
    return {
      configOptions: [
        {
          ...nativeConfig[0],
          currentValue: model,
          options: [
            ...nativeConfig[0].options,
            ...(hasAlternate
              ? [{ value: "alternate", name: "Alternate" }]
              : []),
          ],
        },
        {
          ...nativeConfig[1],
          currentValue: mode,
          options: [
            ...nativeConfig[1].options,
            { value: "plan", name: "Plan" },
            ...(refused ? [{ value: "default", name: "Default" }] : []),
          ],
        },
        {
          id: "thought",
          category: "thought_level",
          type: "select",
          currentValue: variant,
          options: [
            { value: "low", name: "Low" },
            model === "alternate"
              ? { value: "high", name: "High" }
              : { value: "medium", name: "Medium" },
          ],
        },
      ],
    };
  }
  const prompted: unknown[] = [];
  const agent = scriptedAgent({
    load: true,
    async request({ method, params }, connection) {
      switch (method) {
        case "session/load":
          return catalog();
        case "session/resume":
          mode = "ode";
          model = "fixture-base";
          variant = "low";
          await connection.update(scriptedID, {
            sessionUpdate: "config_option_update",
            ...catalog(),
          });
          return catalog();
        case "session/set_config_option": {
          const { configId, value } = object(params)!;
          if (refused?.has(String(value))) throw new AcpError(-32602);
          if (configId === "selected-mode") {
            mode = String(value);
          }
          if (configId === "selected-model") {
            model = String(value);
            variant = "low";
          }
          if (configId === "thought") variant = String(value);
          return catalog();
        }
        case "session/prompt":
          prompted.push({ mode, model, variant });
      }
    },
  });
  return { agent, prompted, catalog };
}

function storageFixture(readSelection?: () => void) {
  const entries = new Map<string, unknown>();
  const logs: string[] = [];
  const storage: Storage = {
    get: async ({ key: storageKey }) => {
      if (storageKey === key) await readSelection?.();
      return { value: entries.get(storageKey) };
    },
    put: ({ key, value }) => {
      entries.set(key, structuredClone(value));
      return Promise.resolve({});
    },
    delete: ({ key }) => {
      entries.delete(key);
      return Promise.resolve({});
    },
    scan: () => Promise.reject(new Error("Unexpected scan")),
    batch: () => Promise.reject(new Error("Unexpected batch")),
  };
  return {
    entries,
    logs,
    harness: (agent: ReturnType<typeof scriptedAgent>) =>
      scriptedHarness(
        agent,
        (context) =>
          new AntigravityAdapter({
            ...context,
            storage,
            log: ({ text }) => logs.push(text),
          }),
      ),
  };
}

Deno.test("ACP previews saved choices and confirms mode, model and thought on cold resume", async () => {
  const store = storageFixture();
  const firstAgent = selectionAgent();
  const first = store.harness(firstAgent.agent);
  await first.start();
  try {
    await first.prompt.send!({ ...input, selection: fact }, call);
    assertEquals(firstAgent.prompted, [chosen]);
    assertEquals(decodeStorageRecord(store.entries.get(key)), chosen);
  } finally {
    await first.native.stop();
  }

  const secondAgent = selectionAgent();
  const second = store.harness(secondAgent.agent);
  await second.start();
  try {
    await second.prompt.send!({ ...input, selectionEdits: [] }, call);
    assertEquals(secondAgent.prompted, [chosen]);
    assertEquals(
      secondAgent.agent.frames.filter((frame) =>
        frame.method === "session/set_config_option"
      ).map((frame) => object(frame.params)?.configId),
      ["selected-mode", "selected-model", "thought"],
    );
    const published = second.observed.flatMap((event) =>
      event.kind === "transcript" && event.value.state?.selection
        ? [event.value.state.selection]
        : []
    );
    assertEquals(published, [{ agent: fact.agent, model: fact.model }, fact]);
    assertEquals(
      (await second.native.sessions.get({ id: scriptedID }, call)).session
        .selection,
      fact,
    );
  } finally {
    await second.native.stop();
  }
});

Deno.test("ACP drops a stale saved model and its thought level on resume", async () => {
  const store = storageFixture();
  store.entries.set(key, chosen);
  const { agent, prompted } = selectionAgent(false);
  const f = store.harness(agent);
  await f.start();
  try {
    await f.prompt.send!({ ...input, selectionEdits: [] }, call);
    assertEquals(prompted, [{
      mode: "plan",
      model: "fixture-base",
      variant: "low",
    }]);
    assertEquals(decodeStorageRecord(store.entries.get(key)), { mode: "plan" });
  } finally {
    await f.native.stop();
  }
});

for (
  const [refused, model] of [
    ["alternate", "fixture-base"],
    ["high", "alternate"],
  ] as const
) {
  Deno.test(`ACP resumes and prompts twice when a saved ${refused} choice is refused`, async () => {
    const store = storageFixture();
    store.entries.set(key, chosen);
    const { agent, prompted } = selectionAgent(true, new Set([refused]));
    const f = store.harness(agent);
    await f.start();
    try {
      for (const correlation of ["first", "second"]) {
        await f.prompt.send!(
          { ...input, correlation, selectionEdits: [] },
          call,
        );
      }
      const current = { mode: "plan", model, variant: "low" };
      assertEquals(prompted, [current, current]);
      assertEquals(
        decodeStorageRecord(store.entries.get(key)),
        refused === "alternate" ? { mode: "plan" } : { mode: "plan", model },
      );
      assertEquals(
        agent.frames.filter(({ method }) =>
          method === "session/set_config_option"
        )
          .map(({ params }) => object(params)?.value),
        refused === "alternate"
          ? ["plan", "alternate"]
          : ["plan", "alternate", "high"],
      );
      assertEquals(
        agent.methods().filter((method) => method === "session/resume").length,
        1,
      );
    } finally {
      await f.native.stop();
    }
  });
}

Deno.test("ACP restore propagates other configuration errors unchanged", async () => {
  const { catalog } = selectionAgent();
  const error = new AcpError(-32603);
  const rejected = await assertRejects(() =>
    restoreSelection(
      catalog(),
      { model: "alternate" },
      () => Promise.reject(error),
      new ModeSelection(() => {}),
    )
  );
  assertStrictEquals(rejected, error);
});

Deno.test("ACP exposes the snapshot catalog and offered saved choices before resume", async () => {
  const store = storageFixture();
  store.entries.set(key, chosen);
  const { agent } = selectionAgent();
  const f = store.harness(agent);
  await f.start();
  try {
    await f.native.capabilities["sessions.live"]!.hold!(
      { ids: [scriptedID] },
      call,
    );
    const catalog = f.native.capabilities["catalogs.session"]!;
    const models = await catalog.models!({ id: scriptedID }, call);
    const agents = await catalog.agents!({ id: scriptedID }, call);
    assertEquals(
      models.items.map(({ ref, variants }) => [ref.model, variants]),
      [
        ["fixture-base", ["low", "medium"]],
        ["alternate", undefined],
      ],
    );
    assertEquals(models.defaults, [{ model: fact.model }]);
    assertEquals(models.defaultVariant, undefined);
    assertEquals(agents.items.map(({ id }) => id), ["ode", "plan"]);
    const displayed = { agent: fact.agent, model: fact.model };
    assertEquals(
      (await f.native.sessions.get({ id: scriptedID }, call)).session.selection,
      displayed,
    );
    assert(
      f.observed.some((event) =>
        event.kind === "transcript" &&
        event.value.state?.selection?.agent === "plan"
      ),
    );
    assert(!agent.methods().includes("session/resume"));
    assert(!agent.methods().includes("session/set_config_option"));
    assertEquals(decodeStorageRecord(store.entries.get(key)), chosen);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP displays the saved variant when the snapshot offers it for the saved model", async () => {
  const store = storageFixture();
  store.entries.set(key, { model: "fixture-base", variant: "medium" });
  const { agent } = selectionAgent();
  const f = store.harness(agent);
  await f.start();
  try {
    await f.native.capabilities["sessions.live"]!.hold!(
      { ids: [scriptedID] },
      call,
    );
    const models = await f.native.capabilities["catalogs.session"]!.models!({
      id: scriptedID,
    }, call);
    assertEquals(models.defaultVariant, "medium");
    assertEquals(
      (await f.native.sessions.get({ id: scriptedID }, call)).session.selection
        ?.variant,
      "medium",
    );
    assert(!agent.methods().includes("session/resume"));
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP logs a failed saved-selection read and still opens the session", async () => {
  const store = storageFixture(() => {
    throw new Error("Selection storage offline");
  });
  const { agent, prompted } = selectionAgent();
  const f = store.harness(agent);
  await f.start();
  try {
    assertEquals(
      (await f.native.sessions.get({ id: scriptedID }, call)).session.id,
      scriptedID,
    );
    await f.prompt.send!({ ...input, selectionEdits: [] }, call);
    assertEquals(prompted, [{
      mode: "ode",
      model: "fixture-base",
      variant: "low",
    }]);
    assertEquals(
      store.logs.filter((text) =>
        text === "Could not read ACP session selection."
      ).length,
      1,
    );
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP preserves a caller abort during a saved-selection read", async () => {
  const controller = new AbortController();
  const reason = new Error("Lookup cancelled");
  const store = storageFixture(() => {
    controller.abort(reason);
    throw new Error("Selection storage offline");
  });
  const { agent } = selectionAgent();
  const f = store.harness(agent);
  await f.start();
  try {
    const rejected = await assertRejects(() =>
      f.native.sessions.get({ id: scriptedID }, { signal: controller.signal })
    );
    assertStrictEquals(rejected, reason);
    assert(!store.logs.includes("Could not read ACP session selection."));
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP persists the confirmed fallback mode across cold resumes", async () => {
  const store = storageFixture();
  store.entries.set(key, chosen);
  const refused = new Set(["plan"]);
  for (const writes of [["plan", "default"], ["default"]]) {
    const { agent, prompted } = selectionAgent(true, refused);
    const f = store.harness(agent);
    await f.start();
    try {
      await f.prompt.send!({ ...input, selectionEdits: [] }, call);
      const fallback = { ...chosen, mode: "default" };
      assertEquals(prompted, [fallback]);
      assertEquals(decodeStorageRecord(store.entries.get(key)), fallback);
      assertEquals(
        agent.frames.filter(({ method, params }) =>
          method === "session/set_config_option" &&
          object(params)?.configId === "selected-mode"
        ).map(({ params }) => object(params)?.value),
        writes,
      );
    } finally {
      await f.native.stop();
    }
  }
});

Deno.test("ACP restores selection from memory across stop and start without Context.storage", async () => {
  const { agent, prompted } = selectionAgent();
  const f = scriptedHarness(agent);
  await f.start();
  try {
    await f.prompt.send!({ ...input, selection: fact }, call);
  } finally {
    await f.native.stop();
  }
  await f.start();
  try {
    await f.prompt.send!({
      ...input,
      correlation: "after-restart",
      selectionEdits: [],
    }, call);
    assertEquals(prompted, [chosen, chosen]);
  } finally {
    await f.native.stop();
  }
});

for (
  const [refused, fallback] of [
    [["plan"], "default"],
    [["plan", "default"], "ode"],
  ] as const
) {
  Deno.test(`ACP learns mode refusals, hides them, and keeps prompting in ${fallback}`, async () => {
    const { agent, prompted } = selectionAgent(true, new Set(refused));
    const f = scriptedHarness(agent);
    await f.start();
    try {
      for (const name of ["first", "repeated"]) {
        await f.prompt.send!({
          ...input,
          correlation: name,
          selection: { agent: "plan" },
        }, call);
      }
      assertEquals(
        prompted,
        Array(2).fill({
          mode: fallback,
          model: "fixture-base",
          variant: "low",
        }),
      );
      assertEquals(
        agent.frames.filter(({ method }) =>
          method === "session/set_config_option"
        )
          .map(({ params }) => object(params)?.value),
        ["plan", "default"],
      );
      const capabilities = f.native.capabilities;
      const agents = await capabilities["catalogs.session"]!.agents!({
        id: scriptedID,
      }, call);
      const watched = await capabilities["catalogs.directory"]!.watch!({
        workspace: { kind: "directory", path: directory },
      }, call);
      const offered = fallback === "default" ? ["ode", "default"] : ["ode"];
      assertEquals(agents.items.map(({ id }) => id), offered);
      assertEquals(watched.values.agents?.value?.map(({ id }) => id), offered);
    } finally {
      await f.native.stop();
    }
  });
}

Deno.test("ACP mode selection uses default and current only when the request is unavailable", () => {
  const mode = {
    configId: "mode",
    selected: "ode",
    values: ["ode", "plan", "default"].map((id) => ({ id, name: id })),
  };
  assertEquals(sessionMode("plan", mode, new Set()), "plan");
  assertEquals(sessionMode("unknown", mode, new Set()), "default");
  assertEquals(sessionMode("plan", mode, new Set(["plan"])), "default");
  assertEquals(sessionMode("unknown", mode, new Set(["default"])), "ode");
  assertEquals(sessionMode("unknown", undefined, new Set()), undefined);
});
