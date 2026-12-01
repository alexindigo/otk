// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";

test.use({ profile: "messages-private-home" });

test(
  "settings.project-execution-draft",
  { tag: ["@settings", "@projects"] },
  async ({ isolatedState: state, page }, info) => {
    const { session } = await state.product("tasks.createSession", {
      directory: state.directory,
    });
    const stream = await wire(page);
    await openSession(state, page, session.id);
    await page.locator(".otk-project-chip-trigger").click();
    await page.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    const section = page.getByRole("region", {
      name: "Execution",
      exact: true,
    });
    const rows = section.getByRole("rowheader");
    await expect(rows).toHaveText(["This project", "Other"]);
    await expect(section.getByText("In effect", { exact: true })).toBeVisible();
    const save = section.getByRole("button", { name: "Save execution" });
    await expect(save).toBeDisabled();
    await section.getByRole("button", { name: /Same as program/ }).click();
    await page.getByText("Host", { exact: true }).last().click();
    await expect(section.getByText("Unsaved.")).toBeVisible();
    if (process.env.OTK_CAPTURE_MH17 === "1") {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: info.outputPath("execution-dark.png"),
        animations: "disabled",
      });
    }
    await save.click();
    await expect(section.getByText("Overridden by this project")).toBeVisible();
    await expect(section.getByText("Saved", { exact: true })).toBeVisible();
    const setting = stream.sent.find(({ frame }) =>
      frame.method === "execution.set"
    )?.frame.params;
    expect(setting).toMatchObject({
      scope: { kind: "project", id: expect.any(String) },
      mode: "host",
    });
  },
);
