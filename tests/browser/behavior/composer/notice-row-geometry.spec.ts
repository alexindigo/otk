// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { promptBox } from "../../support/prompt.ts";
import type { Locator } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "isolated", viewport: { width: 1280, height: 800 } });

async function revertGeometry(group: Locator) {
  const facts = await group.evaluate((el) => {
    const box = (selector: string) =>
      el.querySelector(selector)!
        .getBoundingClientRect();
    const row = box(".otk-record-group-heading");
    // Tree lanes put the glyph and caption on one spanning disclosure.
    const junction = box(".otk-record-group-toggle > .otk-disclosure-icon");
    const label = box(".otk-record-group-toggle > .otk-disclosure-caption");
    const actions = box(".otk-record-row-actions");
    const center = (rect: DOMRect) => rect.top + rect.height / 2;
    return {
      heightDelta: Math.abs(row.height - label.height),
      junctionDelta: Math.abs(center(junction) - center(label)),
      rightDelta: Math.abs(row.right - actions.right),
    };
  });
  expect(facts.heightDelta).toBeLessThanOrEqual(1);
  expect(facts.junctionDelta).toBeLessThanOrEqual(1);
  expect(facts.rightDelta).toBeLessThanOrEqual(0.5);
}

test("composer.2.229 D105: failure and Details stay in the reply footer", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120_000);
  await state.product("prefs.set", { key: "notify.toast", value: false });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Review deployment settings",
  });
  await openSession(state, page, session.id);
  const input = promptBox(page);
  const sent = "Check which settings are required for deployment";
  const notice = page.locator(".otk-composer-notice");
  const record = page.locator(
    '.otk-reply-end [role="alert"][aria-label^="Failed:"]',
  );
  const details = record.getByRole("button", { name: "Details", exact: true });
  const detailBody = record.locator(".otk-failure-detail-body");
  type Stage = "before" | "failed" | "reverted";
  const columns = new Map<string, Partial<Record<Stage, number>>>();

  async function matrix(name: Stage) {
    for (
      const [width, scale] of [[1280, "100"], [1280, "125"], [
        900,
        "125",
      ]] as const
    ) {
      await page.setViewportSize({ width, height: 800 });
      await setTextSize(state, page, scale);
      await expect(page.locator("html")).toHaveCSS(
        "--otk-scale",
        String(Number(scale) / 100),
      );
      // WP3 presents the right panel as a sheet when it does not fit. Keep
      // the conversation in front so the narrow matrix measures painted UI.
      const rightCollapsed = width === 900;
      await state.product("layout.patch", { rightCollapsed });
      await expect(page.locator(".otk-app")).toHaveAttribute(
        "data-right-collapsed",
        String(rightCollapsed),
      );
      await expect(page.locator(".otk-main")).not.toHaveAttribute("inert", "");
      await expect(input).toBeVisible();
      for (
        const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"], [
          "stone",
          "otk-light-stone",
        ]] as const
      ) {
        await state.product("prefs.set", { key: "theme", value: id });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          id,
        );
        await page.evaluate(() => document.fonts.ready);
        if (info.project.name.startsWith("oc-2.")) {
          await page.screenshot({
            path: info.outputPath(`${name}-${theme}-${width}-${scale}.png`),
            animations: "disabled",
            fullPage: true,
          });
        }
        const left = await input.evaluate((el) => {
          const css = getComputedStyle(el);
          return el.getBoundingClientRect().left +
            parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft);
        });
        const key = `${width}/${scale} ${theme}`;
        const values = columns.get(key) ?? {};
        values[name] = left;
        columns.set(key, values);
        await expect(notice).toHaveCount(0);
        if (name !== "before") {
          expect.soft(
            Math.abs(left - values.before!),
            `${key}: ${name} moved the textarea text`,
          ).toBeLessThanOrEqual(1);
        }
        if (name === "failed") {
          await expect(record).toHaveCount(1);
          await expect(record).toBeVisible();
          await expect(details).toBeVisible();
        } else if (name === "reverted") {
          await revertGeometry(page.locator(".otk-revert-group"));
          await expect(record).toHaveCount(0);
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await setTextSize(state, page, "100");
    await expect(page.locator("html")).toHaveCSS("--otk-scale", "1");
    await state.product("layout.patch", { rightCollapsed: false });
    await expect(page.locator(".otk-app")).toHaveAttribute(
      "data-right-collapsed",
      "false",
    );
  }

  await expect(notice).toHaveCount(0);
  await input.fill(sent);
  await matrix("before");
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: [],
    failure: { status: 403, message: "The provider refused scripte." },
  });
  await input.press("Enter");
  await expect(record).toHaveCount(1);
  await matrix("failed");
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(detailBody.locator(".otk-failure-disclosed-reason"))
    .toContainText("scripte");
  await expect(detailBody).toContainText("Diagnostic ID");
  const disclosed = await record.evaluate((el) => {
    const box = (selector: string) =>
      el.querySelector(selector)!.getBoundingClientRect();
    const heading = box(".otk-failure-heading");
    const reason = box(".otk-failure-detail-body");
    return reason.top >= heading.bottom;
  });
  expect(disclosed).toBe(true);
  await details.click();
  await expect(detailBody).toHaveCount(0);
  const { requests } = await state.observe<{ requests: unknown[] }>();
  expect(receivedPrompt(requests, sent)).toBe(true);

  // End 1.19.3's still-busy native run without withdrawing the test prompt.
  if (info.project.name === "oc-1.19.3") {
    await state.product("session.abort", { sessionID: session.id });
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "idle");
  }

  const bubble = page.getByText(sent, { exact: true }).locator(
    "xpath=ancestor::article",
  );
  await bubble.locator(".otk-user-bubble").focus();
  await bubble.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(page.locator(".otk-revert-group")).toContainText(
    "Reverted from",
  );
  await expect(record).toHaveCount(0);
  await matrix("reverted");
  console.log(
    "COMPOSER TEXT LEFT",
    JSON.stringify(Object.fromEntries(columns)),
  );
});
