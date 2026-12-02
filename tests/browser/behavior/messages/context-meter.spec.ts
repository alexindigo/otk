// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";

test.use({ profile: "messages-context" });
const mainProvider = "context-fixture";
const otherProvider = "context-fixture-other";
const modelID = "beam-free";

type NativeModel = { id: string; limit?: { context?: number } };
type NativeProvider = { id: string; models: Record<string, NativeModel> };
type CatalogRow = { provider: string; id: string; context?: number };

test("messages.native-catalog-context-window", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Beam Free context",
  });
  const v2 = state.controller.info!.version.startsWith("2.");
  const fixtureRows = (rows: CatalogRow[]) =>
    rows.filter(({ provider }) =>
      provider === mainProvider || provider === otherProvider
    ).sort((a, b) =>
      a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id)
    );
  const fromProviders = (providers: NativeProvider[]) =>
    fixtureRows(
      providers.flatMap(({ id, models }) =>
        Object.values(models).map((model) => ({
          provider: id,
          id: model.id,
          context: model.limit?.context,
        }))
      ),
    );
  const native = v2
    ? fixtureRows((await state.native<{
      data: (NativeModel & { providerID: string })[];
    }>("/model")).data.map(({ providerID, id, limit }) => ({
      provider: providerID,
      id,
      context: limit?.context,
    })))
    : fromProviders(
      (await state.native<{ providers: NativeProvider[] }>(
        "/config/providers",
      )).providers,
    );
  expect(native, "Native selectable models publish both context limits")
    .toEqual([
      { provider: mainProvider, id: modelID, context: 10000 },
      { provider: otherProvider, id: modelID, context: 20000 },
    ]);
  if (!v2) {
    const directory = await state.native<{ all: NativeProvider[] }>(
      "/provider",
    );
    expect(fromProviders(directory.all), "Fixture models are also in /provider")
      .toEqual(native);
  }
  const catalog = await state.product("models.list", { sessionID: session.id });
  expect(
    fixtureRows(
      catalog.providers.flatMap(({ id, models }) =>
        models.map((model) => ({
          provider: id,
          id: model.id,
          context: model.contextLimit,
        }))
      ),
    ),
    "OTK publishes every selectable fixture model and its native limit",
  ).toEqual(native);
  await openSession(state, page, session.id);
  await prompt(page, "Check catalog context usage");
  await expect(page.locator(".otk-messages")).toContainText(
    "Catalog context reply.",
  );
  await expect(page.locator(`[data-session="${session.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  const meter = page.locator(".otk-context-meter");
  await expect(meter).toHaveAttribute("data-tokens", "2500");
  await expect(meter).toHaveAttribute("data-limit", "10000");
  const fraction = () =>
    page.locator(".otk-context-bar").evaluate((element) =>
      element.firstElementChild!.getBoundingClientRect().width /
      element.getBoundingClientRect().width
    );
  await expect.poll(async () => Math.abs(await fraction() - .25))
    .toBeLessThanOrEqual(.001);
  await expect(meter).toHaveAttribute("title", /10,000/);
  await page.reload();
  await expect(meter).toHaveAttribute("data-limit", "10000");
  await page.locator(".otk-model-picker > button").click();
  await page.locator(".otk-model-picker input[type=search]").fill(
    "Other catalog model",
  );
  await page.locator(
    ".otk-model-picker .otk-picker-row[data-picker-key=" +
      JSON.stringify(JSON.stringify([otherProvider, modelID])) +
      "] .otk-picker-option",
  ).click();
  await expect(
    page.locator(
      ".otk-model-picker:not([inert] *) .otk-composer-model-name:not([inert] *)",
    ),
  )
    .toHaveText("Other catalog model");
  await expect(meter).toHaveAttribute("data-limit", "10000");
  await prompt(page, "Use the other catalog window");
  await expect(meter).toHaveAttribute("data-limit", "20000");
  await expect(meter).toHaveAttribute("data-tokens", "2500");
  await expect(page.locator(`[data-session="${session.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await expect.poll(async () => Math.abs(await fraction() - .125))
    .toBeLessThanOrEqual(.001);
  const child = await state.native<{ id: string }>("/session", "POST", {
    title: "Helper context",
    parentID: session.id,
  });
  await state.product("session.prompt", {
    sessionID: child.id,
    mode: "normal",
    model: { provider: mainProvider, model: modelID },
    parts: [{ kind: "text", text: "Check helper context" }],
  });
  await page.goto(`${state.url}/#/local/${child.id}`);
  await expect(meter).toHaveAttribute("data-limit", "10000");
  await expect(meter).toHaveAttribute("data-tokens", "2500");
  // D17: child usage is visible without joining or exposing the input.
  await expect(page.getByRole("button", {
    name: "Join the conversation",
    exact: true,
  })).toBeVisible();
  await expect(promptBox(page)).toBeHidden();
});
