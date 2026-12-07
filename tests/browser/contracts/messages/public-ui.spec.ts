// SPDX-License-Identifier: LGPL-3.0-only
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { send } from "../../pages/primary-action.ts";
import { wheelViewport } from "../../pages/transcript.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
test.use({ profile: "contract-messages-public-ui" });

test("messages.constrained-toasts-keep-detail-and-actions-reachable", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 400, height: 220 });
  const stack = page.getByRole("region", { name: "Notifications" });
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    await page.goto(`${state.url}/?action-toasts&tall&theme=${theme}`);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    const { card: toast, trigger, close } = await expectOtkNotice(page, {
      title: "Target other",
      kind: "error",
      lifetime: "sticky",
    });
    await expect(toast).toHaveAttribute("data-note", "other");
    const heading = toast.getByText("Target other", { exact: true });
    const open = toast.getByRole("button", {
      name: "Open session",
      exact: true,
    });
    const panel = toast.locator(".otk-popover-panel:popover-open");
    const start = panel.getByText("Fixture · Other", { exact: true });
    const firstDetail = panel.getByText("Detail 1 for other", { exact: true });
    const lastDetail = panel.getByText("Detail 14 for other", { exact: true });
    await expect(heading).toBeInViewport();
    await expect(panel).toHaveCount(0);
    const before = await toast.boundingBox();
    await trigger.click();
    await expect(panel).toBeVisible();
    await expect(start).toBeInViewport();
    await expect(lastDetail).not.toBeInViewport();
    await start.hover();
    await page.mouse.wheel(0, 2000);
    await expect(lastDetail).toBeInViewport();
    await expect(firstDetail).not.toBeInViewport();
    expect(await toast.boundingBox()).toEqual(before);
    await page.screenshot({
      path: info.outputPath(`toast-constrained-${theme}.png`),
    });
    await page.mouse.wheel(0, -2000);
    await expect(start).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(heading).toBeInViewport();
    const cardTrack = toast.getByRole("scrollbar", { name: "Vertical scroll" });
    // The card body has its own scrollport at this height, separate from
    // the Details panel. Reach the footer through that scrollport.
    const cardBody = toast.locator(".otk-surface-body:has(> .otk-toast-row)");
    await wheelViewport(cardBody, 400, trigger);
    await expect(open).toBeInViewport();
    await open.click();
    await expect(page.locator("[data-toast-view]")).toHaveText("other");
    // Opening the session removes the footer action but preserves the card's
    // reader position. Wheel the card back to its header to dismiss it.
    await wheelViewport(cardBody, -400, cardTrack);
    await expect(close).toBeInViewport();
    await close.click();
    await expect(toast).toHaveCount(0);
    await expect(stack.locator('[data-note="refused"]')).toHaveCount(1);
  }
});

for (const scenario of ["lifetime", "source"] as const) {
  test(`messages.lazy-preview-${scenario}`, {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.addInitScript(() => {
      const counts: Record<string, number> = {};
      Object.assign(window, { previewEncodes: counts });
      const encode = TextEncoder.prototype.encode;
      TextEncoder.prototype.encode = function (text) {
        if (text?.startsWith("OTK_LAZY_PREVIEW_")) {
          const key = text.slice(17).split(":", 1)[0];
          counts[key] = (counts[key] ?? 0) + 1;
        }
        return encode.call(this, text);
      };
    });
    const url = new URL(state.url);
    url.searchParams.set("lazy-preview", "");
    await page.goto(url.href);
    const row = (name: string) =>
      page.locator(`[data-native-record="${name}"]`);
    const toggle = (name: string) =>
      row(name).getByRole("button", {
        name: `Unsupported part: ${name}`,
        exact: true,
      });
    const counts = () =>
      page.evaluate(() =>
        (window as unknown as { previewEncodes: Record<string, number> })
          .previewEncodes
      );
    await expect(toggle("legacy")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(await counts()).toEqual({});
    // WP16 still discloses the record's exact clock even without source bytes.
    // Opening that outer record must not invent a Source fold or encode a preview.
    await toggle("absent").click();
    await expect(row("absent").locator("[data-record-time]")).toBeVisible();
    await expect(row("absent").locator(".otk-native-source")).toHaveCount(0);
    expect(await counts()).toEqual({});
    if (scenario === "source") {
      await toggle("explicit").click();
      await expect(row("explicit").locator("pre")).toHaveText(
        "OTK_LAZY_PREVIEW_explicit:",
      );
      await expect(row("explicit")).toContainText(
        "90000 bytes - Preview truncated",
      );
      expect(await counts()).toEqual({ explicit: 1 });
      await toggle("empty").click();
      await expect(row("empty").locator("pre")).toHaveJSProperty(
        "textContent",
        "",
      );
      await expect(row("empty")).toContainText("7 bytes - Preview truncated");
      await page.locator("[data-source-preview]").click();
      await expect(page.locator("[data-copied-preview]")).toHaveJSProperty(
        "textContent",
        "  exact <source>**payload**</source>\n",
      );
      expect(await counts()).toEqual({ explicit: 1 });
      return;
    }
    await page.locator("[data-update-preview]").click();
    await expect(page.locator("[data-preview-generation]")).toHaveText("1");
    expect(await counts()).toEqual({});
    await page.locator("[data-mount-preview]").click();
    await expect(row("legacy")).toHaveCount(0);
    await page.locator("[data-mount-preview]").click();
    await expect(toggle("legacy")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(await counts()).toEqual({});
    await toggle("legacy").click();
    const prefix = "OTK_LAZY_PREVIEW_legacy1:";
    const expected = prefix +
      "\u20ac".repeat(Math.floor((16384 - prefix.length) / 3));
    await expect(row("legacy").locator("pre")).toHaveJSProperty(
      "textContent",
      expected,
    );
    await expect(row("legacy")).toContainText(
      `${prefix.length + 60000} bytes - Preview truncated`,
    );
    expect(await counts()).toEqual({ legacy1: 1 });
    await toggle("legacy").click();
    await expect(row("legacy").locator("pre")).toHaveCount(0);
    expect(await counts()).toEqual({ legacy1: 1 });
    await page.locator("[data-mount-preview]").click();
    await expect(row("legacy")).toHaveCount(0);
    await page.locator("[data-mount-preview]").click();
    await expect(toggle("legacy")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(await counts()).toEqual({ legacy1: 1 });
    await page.locator("[data-update-preview]").click();
    await expect(page.locator("[data-preview-generation]")).toHaveText("2");
    expect(await counts()).toEqual({ legacy1: 1 });
    await toggle("legacy").click();
    await expect(row("legacy").locator("pre")).toContainText(
      "OTK_LAZY_PREVIEW_legacy2:",
    );
    expect(await counts()).toEqual({ legacy1: 1, legacy2: 1 });
    await toggle("legacy").click();
    await toggle("legacy").click();
    await expect(row("legacy").locator("pre")).toBeVisible();
    expect(await counts()).toEqual({ legacy1: 1, legacy2: 2 });
  });
}

test("messages.public-ui-action-controls-never-end-silently", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(state.url);
  const action = (id: string) => page.locator(`[data-action="${id}"]`);
  const button = (id: string) =>
    action(id).getByRole("button", { name: id, exact: true });
  // D87: both outcomes go to the one notice owner, not the triggering control.
  await button("Open unobserved").click();
  const unobserved = await expectOtkNotice(page, {
    title: "Open unobserved failed",
    reason: "The fixture view did not open.",
    recovery: "Choose the fixture again",
    lifetime: "sticky",
    kind: "error",
  });
  await expect(action("Open unobserved").getByRole("alert")).toHaveCount(0);
  await expect(action("Open unobserved")).not.toContainText(
    "The fixture view did not open.",
  );
  await unobserved.close.click();
  await button("Open failing").click();
  const failing = await expectOtkNotice(page, {
    title: "Open failing failed",
    reason: "OTK couldn't complete this action.",
    recovery: "Choose the fixture again",
    lifetime: "sticky",
    kind: "error",
    inspectDetails: async (details) => {
      await expect(details).not.toContainText("fixture rejection");
      await expect(details.getByText("Diagnostic ID", { exact: true }))
        .toBeVisible();
    },
  });
  await expect(failing.card).toContainText(
    "OTK couldn't complete this action.",
  );
  await expect(failing.card).not.toContainText("fixture rejection");
  await expect(action("Open failing").locator(".otk-feedback-status"))
    .toHaveCount(0);
  await expect(button("Open failing")).toBeEnabled();
  // Unavailable is disabled with its reason; a self-target is not offered.
  await expect(button("Open closed")).toBeDisabled();
  await expect(action("Open closed")).toContainText("Server offline");
  await expect(action("Open self").getByRole("button")).toHaveCount(0);
  await expect(button("Open late")).toBeDisabled();
  await page.getByRole("button", { name: "Install action owner", exact: true })
    .click();
  await expect(button("Open late")).toBeEnabled();
});

test(
  "messages.notification-open-controls-observe-the-view-and-refuse-self-targets",
  {
    tag: ["@messages", "@contracts"],
  },
  async ({ isolatedState: state, page }) => {
    const url = new URL(state.url);
    url.searchParams.set("action-toasts", "");
    await page.goto(url.href);
    const stack = page.getByRole("region", { name: "Notifications" });
    const toast = (id: string) => stack.locator(`[data-note="${id}"]`);
    const view = page.locator("[data-toast-view]");
    const name = { name: "Open session", exact: true };
    const open = (id: string) => toast(id).getByRole("button", name);
    const expectCurrent = async (id: string, label: string) => {
      await expect(view).toHaveText(id);
      await expect(toast(id).getByText(`Fixture · ${label}`, { exact: true }))
        .toBeVisible();
      await expect(open(id)).toHaveCount(0);
      await expect(toast(id).getByRole("link", name)).toHaveCount(0);
    };
    const expectRefusal = async (id: string) => {
      const failure = await expectOtkNotice(page, {
        title: "Open session failed",
        reason:
          "The requested view did not open. Your current view and input were kept.",
        kind: "error",
        lifetime: "sticky",
        inspectDetails: async (details) => {
          await expect(details.getByText("Open session", { exact: true }))
            .toBeVisible();
        },
      });
      await expect(failure.card.getByRole("link", name))
        .toHaveAttribute("href", `#/local/${id}`);
      await expect(toast(id)).not.toContainText("did not open");
      await failure.close.click();
    };
    await expectCurrent("current", "Current");
    await open("refused").click();
    await expectRefusal("refused");
    await expect(view).toHaveText("current");
    await open("other").click();
    await expectCurrent("other", "Other");
    await page.getByRole("button", { name: "Hide session view", exact: true })
      .click();
    await expect(page.locator("[data-toast-settings]")).toBeVisible();
    await open("other").click();
    await expectRefusal("other");
    await expect(view).toHaveCount(0);
    await page.getByRole("button", { name: "Allow session view", exact: true })
      .click();
    await open("other").click();
    await expectCurrent("other", "Other");
    await expect(page.locator("[data-toast-settings]")).toHaveCount(0);
  },
);

test("messages.public-ui-external-tools-callbacks-isolation", {
  tag: ["@messages", "@contracts", "@composer"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(state.url);
  // Decision 6: all evidence states render, including grey for no evidence.
  const lights = page.locator("[data-visual-gallery] .otk-status-light");
  await expect(lights).toHaveCount(6);
  expect(
    await lights.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-state"))
    ),
  ).toEqual([
    "blocked",
    "working",
    "finished",
    "dependencies",
    "none",
    "working",
  ]);
  await expect(lights.nth(3)).toHaveAttribute(
    "aria-label",
    "Running in terminal (0)",
  );
  await expect(lights.nth(4)).toHaveAttribute(
    "aria-label",
    "No known activity",
  );
  // 2.114/dx-2 gives inert unknown-part leaves the same lane styling as tools.
  const registeredTools = page.locator("#registered button.otk-tool-toggle");
  await expect(registeredTools).toHaveCount(2);
  await expect(page.locator("#registered [data-external-tool]")).toHaveCount(0);
  await registeredTools.and(page.locator("#registered > .otk-tool-line button"))
    .click();
  await registeredTools.and(page.locator("#registered .otk-message button"))
    .click();
  await expect(page.locator("#registered [data-external-tool]")).toHaveCount(2);
  await expect(page.locator("[data-library-code] .otk-token").first())
    .toBeAttached();
  await expect(page.locator("[data-library-code] code")).toHaveJSProperty(
    "textContent",
    "const externalResult: number = 7;",
  );
  const token = page.locator("[data-library-code] .otk-token").first(),
    dark = await token.evaluate((e) => getComputedStyle(e).color);
  await page.locator("[data-light]").click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-otk-theme",
    "otk-light",
  );
  await expect.poll(() => token.evaluate((e) => getComputedStyle(e).color)).not
    .toBe(dark);
  await page.locator("[data-dark]").click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-otk-theme",
    "otk-dark",
  );
  await expect.poll(() => token.evaluate((e) => getComputedStyle(e).color))
    .toBe(dark);
  await expect(page.locator("#isolated [data-external-tool]")).toHaveCount(0);
  await expect(page.locator("#isolated .otk-tool-toggle")).toContainText(
    "external-probe Initial result",
  );
  await expect(page.locator("#isolated .otk-tool-verb")).toHaveText(
    "external-probe",
  );
  await expect(page.locator("#isolated .otk-tool-brief")).toHaveText(
    "Initial result",
  );
  const isolatedTool = page.locator("#isolated button.otk-tool-toggle");
  await expect(isolatedTool).toHaveAttribute("aria-expanded", "false");
  await isolatedTool.click();
  await expect(page.locator("#isolated .otk-tool-body")).toBeVisible();
  await expect(page.locator("#isolated .otk-tool-output")).toHaveText(
    "Reusable output",
  );
  await expect(page.locator("#isolated .otk-tool-body .otk-tool-summary"))
    .toHaveCount(0);
  await page.locator("[data-update]").click();
  await expect(registeredTools.first()).toContainText("Inspect");
  await expect(registeredTools.first()).toContainText("external target");
  await expect(page.locator("#registered .otk-tool-body").first())
    .toBeVisible();
  await expect.poll(() =>
    page.locator("[data-external-tool] .otk-tool-summary").evaluateAll((rows) =>
      rows.every((e) => e.textContent!.includes("Updated result"))
    )
  ).toBe(true);
  await page.locator("[data-open]").first().click();
  await expect(page.locator("#opened")).toHaveText("child-probe");
  await expect(page.locator("[data-external-part]")).toHaveText(
    "Injected part: agent",
  );
  await expect(page.locator("[data-typed-part]")).toHaveText(
    "Feature part: Updated result",
  );
  await expect(page.locator("#registered")).toContainText(
    "Unsupported part: future.card",
  );
  await page.getByRole("button", { name: "Inject draft" }).click();
  await expectPrompt(promptBox(page), "Injected draft");
  // D102: the plain ModeControl face has its own slot in settings.
  await expect(
    page.getByRole("group", { name: "Next message settings", exact: true })
      .locator(".otk-composer-mode-slot > .otk-prompt-setting"),
  ).toHaveText(
    "External-Agent",
  );
  await promptBox(page).click();
  await expect(promptBox(page)).toBeFocused();
  expect(
    await promptBox(page).evaluate((e) => e.closest(".otk-composer") === null),
  ).toBe(true);
  await expect(promptBox(page)).toHaveCSS(
    "outline-style",
    "solid",
  );
  await send(page).click();
  await expectPrompt(promptBox(page), "");
  await expect.poll(() =>
    page.locator("#submitted").textContent().then((s) => JSON.parse(s!))
  ).toEqual([{ kind: "text", text: "Injected draft" }, {
    kind: "text",
    text: "external transform",
  }]);
  await expect(page.locator("[data-external-dock]")).toHaveCount(0);
  await page.locator("[data-capability]").click();
  await page.locator("[data-external-dock]").click();
  await expect(page.locator("[data-external-dock]")).toHaveText(
    "Injected dock 1",
  );
  await page.locator("[data-external-takeover]").click();
  await expect(page.locator("#opened")).toHaveText("typed external reply");
  await page.locator("[data-open-dialog]").click();
  await expect(page.locator("[data-external-dialog]")).toContainText(
    "Feature-owned dialog",
  );
  await page.locator("[data-close-dialog]").click();
  await expect(page.locator("[data-external-dialog]")).toHaveCount(0);
  await page.locator(".otk-display-menu > button").click();
  await expect(
    page.locator(".otk-display-menu label").filter({
      hasText: "Consumer compact layout",
    }),
  ).toBeAttached();
  await page.locator('input[name="consumer.compact"]').click();
  await expect(page.locator("[data-consumer-preference]")).toHaveText("true");
  await expect(page.locator('input[name="consumer.compact"]')).toBeChecked();
});
