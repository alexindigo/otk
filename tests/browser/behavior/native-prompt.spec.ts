// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../support/prompt.ts";
import { expect, test } from "../fixtures/evidence.ts";
import { receivedPrompt } from "../fixtures/provider.ts";
import {
  expectCurrentSessionStatus,
  newSessionInTask,
  seedSessionTask,
} from "../pages/crumbs.ts";

test(
  "smoke.native-prompt",
  { tag: ["@smoke", "@smoke.native-prompt", "@transport"] },
  async ({ state, page }) => {
    const seed = await state.native<{ id: string }>("/session", "POST", {
      title: "Smoke seed",
    });
    await seedSessionTask(state, seed.id, "Smoke task");
    await state.product("sessions.opened", {
      sessionID: seed.id,
      opened: true,
    });
    await state.product("layout.patch", {
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(state.url);
    await page.locator(
      `[data-project=${JSON.stringify(state.directory)}] .otk-project-open`,
    ).click();
    await expect(promptBox(page)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${seed.id}$`));
    await newSessionInTask(page).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    const prompt = `Trusted native smoke ${state.lease.lease}`;
    const prefix = "A visible incremental prefix";
    const final = `${prefix}\nand its final suffix.`;
    const gate = await state.queue(
      [`${prefix}\n`, "and its final suffix."],
      "stepped",
    );
    const composer = promptBox(page);
    await composer.fill(prompt);
    await composer.press("Enter");
    await expect(page).toHaveURL(new RegExp(`#/local/${state.sessionID("")}`));
    await expect(page).not.toHaveURL(new RegExp(`${seed.id}$`));
    const id = new URL(page.url()).hash.split("/").at(-1)!;
    await expect.poll(async () => {
      const observation = await state.observe<{ requests: unknown[] }>();
      return receivedPrompt(observation.requests, prompt);
    }).toBe(true);
    await state.release(gate.gate);
    const reply = page.locator("[data-role=assistant] .otk-text");
    await expect(reply).toHaveText(prefix);
    await state.release(gate.gate);
    await expect(reply).toHaveText(final);
    await expectCurrentSessionStatus(page, id, "idle");
    await expect(page).toHaveURL(new RegExp(`${id}$`));
    await page.reload();
    await expect(page.locator("[data-role=assistant] .otk-text")).toHaveText(
      final,
    );
    await expect(promptBox(page)).toBeVisible();
  },
);
