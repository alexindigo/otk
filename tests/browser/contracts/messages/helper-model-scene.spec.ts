// SPDX-License-Identifier: LGPL-3.0-only
import type { CatalogChunk, ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "contract-messages-helper-model" });

test("messages.helper-model-failure-scene", {
  tag: ["@contracts", "@messages"],
}, async ({ isolatedState: state, page }, info) => {
  const sessionID = "tstv1-otk";
  const dev = "p-0123456789abcdef0123";
  const parent = await state.product("session.get", { sessionID });
  expect(parent.owner).toBe(dev);
  await expect.poll(async () => {
    const { frames } = await state.observe<{ frames: ServerFrame[] }>();
    const profile = frames.filter((frame) => frame.t === "programs").pop()
      ?.profiles?.find(({ instance }) => instance === dev);
    const openAI = (instance: string) => {
      const chunks = frames.filter((frame): frame is Extract<
        CatalogChunk,
        { kind: "models" }
      > =>
        frame.t === "catalog.chunk" && frame.kind === "models" &&
        frame.instance === instance && frame.directory === parent.directory
      );
      const complete = chunks.filter(({ last }) => last).pop();
      if (!complete) return;
      const items = chunks.flatMap(({ transfer, items }) =>
        transfer === complete.transfer ? items : []
      );
      const providers = items.filter((item) => item.kind === "provider");
      return {
        name: providers.find(({ id }) => id === "openai")?.name,
        models: items.flatMap((item) =>
          item.kind === "model" && item.providerID === "openai"
            ? [item.model]
            : []
        ),
      };
    };
    return { profile, owner: openAI(dev), host: openAI("host") };
  }).toMatchObject({
    profile: {
      label: "Dev agents",
      templateLabel: "Dev agents",
      status: "running",
    },
    owner: { name: "OpenAI", models: [{ id: "gpt-5.4" }] },
    host: {
      name: "OpenAI",
      models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
    },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await state.product("prefs.set", { key: "expandDelegation", value: true });
  await openSession(state, page, sessionID, {
    rightCollapsed: true,
    leftCollapsed: true,
  });
  const rows = page.locator(
    '[data-native-record="opencode-v2/synthetic"].is-error',
  );
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Write lifetime regression coverage");
  await expect(rows.nth(1)).toContainText(
    "Implement owner-bound private teardown",
  );
  for (
    const [name, theme] of [
      ["dark", "otk-dark"],
      ["linen", "otk-light"],
      ["stone", "otk-light-stone"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await info.attach(`helper-model-${name}`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
  }
});
