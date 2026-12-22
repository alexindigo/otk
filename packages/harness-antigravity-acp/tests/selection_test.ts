// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { PromptSendInput, Storage } from "@otk/contract";
import { object } from "../acp.ts";
import { AntigravityAdapter } from "../adapter.ts";
import { AcpError } from "../rpc.ts";
import { sessionMode } from "../selection.ts";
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
  refusedModes?: ReadonlySet<string>,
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
            ...(refusedModes ? [{ value: "default", name: "Default" }] : []),
          ],
        },
        {
          id: "thought",
          category: "thought_level",
          type: "select",
          currentValue: variant,
          options: [
            { value: "low", name: "Low" },
            ...(model === "alternate" ? [{ value: "high", name: "High" }] : []),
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
          if (configId === "selected-mode") {
            if (refusedModes?.has(String(value))) throw new AcpError(-32602);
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
  return { agent, prompted };
}

function storageFixture() {
  const entries = new Map<string, unknown>();
  const storage: Storage = {
    get: ({ key }) => Promise.resolve({ value: entries.get(key) }),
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
    harness: (agent: ReturnType<typeof scriptedAgent>) =>
      scriptedHarness(
        agent,
        (context) => new AntigravityAdapter({ ...context, storage }),
      ),
  };
}

Deno.test("ACP restores persisted mode, model and thought before publishing on cold resume", async () => {
  const store = storageFixture();
  const firstAgent = selectionAgent();
  const first = store.harness(firstAgent.agent);
  await first.start();
  try {
    await first.prompt.send!({ ...input, selection: fact }, call);
    assertEquals(firstAgent.prompted, [chosen]);
    assertEquals(store.entries.get(key), chosen);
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
    assert(published.length > 0);
    for (const selected of published) assertEquals(selected, fact);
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
    assertEquals(store.entries.get(key), { mode: "plan" });
  } finally {
    await f.native.stop();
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
