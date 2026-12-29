// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({
  profile: "contract-visual-styles",
  timezoneId: "America/Los_Angeles",
});

test("messages.execution-stopping-errors-only", {
  tag: ["@visual", "@isolated", "@messages"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(
    `${state.url}/?scene=failure-layout&surface=execution-errors`,
  );
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const recovered = page.locator('[data-message="recovered"]');
  await expect(recovered.locator(".otk-reply-end .otk-turn-path-row.is-error"))
    .toHaveCount(0);
  await expect(recovered.locator(".otk-reply-end .otk-failure-content"))
    .toHaveCount(0);
  const fold = recovered.getByRole("button", { name: "2 steps", exact: true });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  const badge = fold.getByRole("img", { name: "1 error", exact: true });
  await expect(badge).toContainText("x 1");
  await badge.hover();
  await expect(page.getByRole("tooltip")).toContainText(
    "Run grep - Exit code 1: grep found no matching record.",
  );
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  const error = recovered.locator('[data-turn-path-kind="error"]');
  await expect(error).toBeVisible();
  await error.getByRole("button", { name: "Run grep", exact: true }).click();
  await expect(error).toContainText("Full retained shell output");
  await expect(error).toContainText("Complete diagnostic:");
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 1100 });
    for (const id of ["stopped", "stopped-repeated"]) {
      const end = page.locator(`[data-message="${id}"] .otk-reply-end`);
      const reason = end.locator(".otk-failure-main-reason").first();
      await expect(reason).toBeVisible();
      await expect(reason).toContainText(
        "without losing this explanatory line.",
      );
      await expect(end.locator(".is-summary-only")).toHaveCount(0);
      await expect(
        end.getByRole("button", { name: "Show in Work log", exact: true })
          .first(),
      ).toBeVisible();
      expect(
        await reason.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    }
  }
});

test("visual.record-tree-content-gutter-preserves-both-artwork-axes", {
  tag: ["@visual", "@isolated", "@messages"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    await page.goto(`${state.url}/?scene=uiconv&surface=record-tree`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    await page.evaluate(
      (theme) =>
        (globalThis as unknown as { styleTest: { theme(id: string): void } })
          .styleTest.theme(theme),
      theme,
    );
    const records = page.locator('[data-native-record="consumer/record-axis"]');
    await expect(records).toHaveCount(2);
    for (const record of await records.all()) {
      const toggle = record.locator(".otk-tool-toggle");
      await toggle.press("ArrowRight");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const axes = await record.evaluate((el) => {
        // Tree lanes place spanning disclosure artwork on the node track.
        const axis = (selector: string) => {
          const box = el.querySelector(selector)!.getBoundingClientRect();
          return box.x + box.width / 2;
        };
        return {
          art: axis(".otk-tree-trigger > .otk-disclosure-lead"),
          guide: axis(".otk-tree-region .otk-tree-junction"),
          box: axis(".otk-tree-trigger > .otk-disclosure-icon"),
          junction: axis(".otk-tool-state > .otk-tree-junction"),
        };
      });
      expect(
        Math.abs(axes.art - axes.guide),
        `${theme} ${await record.textContent()}`,
      ).toBeLessThanOrEqual(1);
      expect(Math.abs(axes.box - axes.junction), theme).toBeLessThanOrEqual(1);
    }
  }
});

test("visual.failure-layout-shares-placement-disclosure-and-metadata", {
  tag: ["@visual", "@isolated", "@messages"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    for (
      const surface of [
        "main",
        "interval",
        "reconnect",
        "settings",
        "footer",
        "send",
        "icons",
        "tree",
        "forms",
      ]
    ) {
      const scene = surface === "main"
        ? "error-surfaces"
        : ["send", "icons", "tree"].includes(surface)
        ? "uiconv"
        : surface === "forms"
        ? "forms"
        : "failure-layout";
      await page.goto(`${state.url}/?scene=${scene}&surface=${surface}`);
      await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
      await page.evaluate((theme) => {
        const driver = globalThis as unknown as {
          styleTest: { theme(id: string): void };
        };
        driver.styleTest.theme(theme);
      }, theme);
      await page.evaluate(() => document.fonts.ready);
      await expect(
        page.locator(
          "details, summary, select",
        ),
      ).toHaveCount(0);
      const overflow = await page.locator(".otk-failure-content").evaluateAll((
        elements,
      ) => elements.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
      expect(overflow).toBe(0);
      for (
        const details of await page.locator(
          ".otk-failure-details button:visible",
        )
          .all()
      ) {
        const trailing = await details.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(
            el.querySelector(".otk-disclosure-label")!,
          );
          return el.getBoundingClientRect().right -
            text.getBoundingClientRect().right;
        });
        expect(trailing).toBeGreaterThan(1);
      }
      for (
        const connection of await page.locator(".otk-connection:visible").all()
      ) {
        const geometry = await connection.evaluate((el) => {
          const box = (selector: string) =>
            el.querySelector(selector)?.getBoundingClientRect();
          const lamp = box(".otk-connection-light"),
            details = box(".otk-disclosure-icon");
          const style = getComputedStyle(el);
          return {
            axes: lamp && details
              ? Math.abs(
                lamp.x + lamp.width / 2 - details.x - details.width / 2,
              )
              : 0,
            headings: Array.from(el.querySelectorAll(".otk-failure-heading"))
              .map((heading) =>
                Math.abs(
                  heading.getBoundingClientRect().left -
                    el.getBoundingClientRect().left -
                    parseFloat(style.gridTemplateColumns) -
                    parseFloat(style.columnGap),
                )
              ),
          };
        });
        expect(geometry.axes).toBeLessThanOrEqual(1);
        expect(geometry.headings.every((offset) => offset <= 1)).toBe(true);
      }
      for (const failure of await page.locator(".otk-failure-content").all()) {
        const edges = await failure.evaluate((el) =>
          Array.from(el.querySelectorAll(
            ".otk-failure-heading, .otk-failure-main-reason, .otk-failure-action, .otk-disclosure-label",
          )).filter((node) => node.getClientRects().length).map((node) =>
            node.getBoundingClientRect().left
          )
        );
        const disclosure = failure.getByRole("button", {
          name: "Details",
          exact: true,
        });
        if (
          await failure.evaluate((el) => el.classList.contains("is-feedback"))
        ) {
          const more = failure.getByRole("button", { name: "More actions" });
          if (await more.isVisible()) {
            await more.click();
            await expect(
              page.getByRole("menuitem", { name: "Details", exact: true }),
            )
              .toHaveCount(0);
            await page.keyboard.press("Escape");
          }
          await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        } else await expect(failure.locator("[aria-expanded]")).toHaveCount(1);
        await expect(failure.locator(".otk-tree-node, .otk-tree-connector"))
          .toHaveCount(0);
        if (edges.length > 1) {
          expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(
            1,
          );
        }
      }
      for (
        const record of await page.locator(
          ".otk-tool-line:has(.otk-failure-content.is-record)",
        ).all()
      ) {
        const edges = await record.evaluate((el) => {
          // The spanning trigger includes both artwork lanes. Its caption,
          // not the hit target's outer edge, shares the failure text track.
          const heading = el.querySelector(
            ".otk-tool-state > .otk-tree-trigger .otk-disclosure-label",
          )!;
          return [
            heading,
            el.querySelector(".otk-failure-main-reason")!,
            el.querySelector(".otk-failure-details .otk-disclosure-label")!,
          ].map((node) => node.getBoundingClientRect().left);
        });
        expect(
          Math.max(...edges) - Math.min(...edges),
          `${surface}/${theme} record heading and failure edge`,
        ).toBeLessThanOrEqual(1);
      }
      for (
        const toggle of await page.locator(
          ".otk-disclosure-toggle:visible, .otk-disclosure-button:visible",
        )
          .all()
      ) {
        const gaps = await toggle.evaluate((el) => {
          const slot = el.querySelector(".otk-disclosure-icon")!
            .getBoundingClientRect();
          const icon = el.querySelector(".otk-disclosure-icon svg")!
            .getBoundingClientRect();
          return [
            icon.left - slot.left,
            slot.right - icon.right,
            icon.top - slot.top,
            slot.bottom - icon.bottom,
          ];
        });
        expect(
          Math.max(...gaps) - Math.min(...gaps),
          `${surface}/${theme} disclosure gaps`,
        ).toBeLessThanOrEqual(1);
      }
      if (surface === "main") {
        await expect(page.locator('[data-tool="bash"] .otk-failure-heading'))
          .toHaveCount(0);
        const prompt = page.getByRole("textbox", {
          name: "Prompt",
          exact: true,
        });
        await expect(prompt).toContainText(
          "Keep this draft while the failure is shown.",
        );
        const pills = prompt.locator(".otk-prompt-pill");
        await expect(pills).toHaveText([
          "readable-notes.txt",
          "unreadable-attachment.txt",
          "oversize-attachment.txt",
        ]);
        await expect(pills.filter({ hasText: "unreadable-attachment.txt" }))
          .toHaveClass(/\bhas-error\b/);
        await expect(page.locator(".otk-prompt-pill .otk-failure-content"))
          .toHaveCount(0);
        await expect(
          page.locator(".otk-prompt-attachments .otk-field-feedback"),
        ).toHaveCount(1);
        await expect(
          pills.filter({ hasText: "oversize-attachment.txt" }),
        ).toHaveClass(/\bhas-error\b/);
        await expect(prompt.locator(".otk-prompt-pill.has-error")).toHaveCount(
          2,
        );
        await expect(
          page.locator(".otk-prompt-pill:not(.has-error)").filter({
            hasText: "readable-notes.txt",
          }),
        )
          .toHaveText("readable-notes.txt");
        await expect(
          page.locator(".otk-prompt-attachments .otk-field-feedback:visible"),
        ).toHaveText(/^Each upload must be \d+ MiB or smaller$/);
        await expect(page.locator(".otk-prompt-tray")).toHaveCount(0);
        const attachment = page.locator(
          '.otk-toast[data-note="operation/local/attachment-review"]',
        );
        await expect(attachment.locator(".otk-toast-title")).toHaveText(
          "Reading attachment failed",
        );
        await expect(
          attachment.getByText("unreadable-attachment.txt", { exact: true }),
        ).toBeVisible();
        await expect(attachment.locator(".otk-toast-body")).toHaveText(
          "The attachment could not be read",
        );
        await expect(
          page.locator(".otk-toast").filter({
            hasText: "The attachment could not be read",
          }),
        ).toHaveCount(1);
        await expect(
          page.locator(".otk-operation-feedback .otk-composer-notice-icon"),
        ).toHaveCount(1);
        await expect(
          page.locator(".otk-operation-feedback .otk-failure-signal"),
        ).toHaveCount(0);
        await expect(page.locator(".otk-toast .otk-failure-signal"))
          .toHaveCount(0);
        const sendNotice = page.locator(".otk-toast").filter({
          has: page.getByRole("link", {
            name: "Error presentation review",
            exact: true,
          }),
        });
        await expect(sendNotice.locator(".otk-toast-session")).toBeVisible();
        const plain = page.locator('.otk-toast[data-note="ordinary-review"]');
        await expect(plain.locator(".otk-toast-lead svg")).toHaveCount(1);
        await expect(plain.locator("[data-signal]")).toHaveCount(0);
        await expect(plain.locator(".otk-toast-title")).toHaveText(
          "Project saved",
        );
        const toastOffsets = await page.locator(
          ".otk-toast-title",
        ).evaluateAll((elements) =>
          elements.map((element) => {
            const row = element.closest(".otk-toast-line")!;
            return element.getBoundingClientRect().left -
              row.getBoundingClientRect().left;
          })
        );
        expect(toastOffsets).toHaveLength(3);
        for (const offset of toastOffsets) {
          expect(Math.abs(offset)).toBeLessThanOrEqual(1);
        }
        const toggle = sendNotice.getByRole("button", {
          name: "Details",
          exact: true,
        });
        await expect(toggle).toBeVisible();
        await toggle.press("Enter");
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        await expect(sendNotice.locator(".otk-toast-details")).toContainText(
          "the account has no remaining credit",
        );
        await page.keyboard.press("Escape");
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        const footer = page.locator(".otk-inbox-footer");
        await expect(footer.locator(".otk-connection-light"))
          .toHaveAttribute("data-connection-state", "error");
        await expect(footer.locator(".otk-failure-content")).toHaveCount(0);
        const fileDetails = attachment.getByRole("button", {
          name: "Details",
          exact: true,
        });
        await fileDetails.press("Enter");
        await expect(fileDetails).toHaveAttribute("aria-expanded", "true");
        const panel = await fileDetails.getAttribute("aria-controls");
        const detail = page.locator(`[id="${panel}"]`);
        await expect(
          detail.getByText("The attachment could not be read", { exact: true }),
        ).toBeVisible();
        await fileDetails.press("Escape");
        await expect(fileDetails).toHaveAttribute("aria-expanded", "false");
      }
      if (surface === "interval") {
        await expect(page.locator(".otk-record-group-heading").first())
          .toHaveText("1 permission · 2 failed");
        await expect(page.locator(".otk-native-record .otk-failure-heading"))
          .toHaveCount(0);
        // WP3 moves the native record's brief into its own heading slot.
        // FailureContent must still not introduce a second heading/brief.
        await expect(page.locator(".otk-failure-content .otk-tool-brief"))
          .toHaveCount(0);
        await expect(page.locator(".otk-failure-reason:visible")).toHaveCount(
          2,
        );
        const colors = await page.locator(
          ".otk-record-group-heading .otk-chrome-meta",
        ).first()
          .evaluate((el) => {
            const canonical = document.createElement("span");
            canonical.className = "otk-chrome-meta";
            el.after(canonical);
            const result = {
              actual: getComputedStyle(el).color,
              meta: getComputedStyle(canonical).color,
              weight: getComputedStyle(el).fontWeight,
            };
            canonical.remove();
            return result;
          });
        expect(colors.actual).toBe(colors.meta);
        expect(colors.weight).toBe("400");
        const record = page.locator(".otk-native-record").first();
        await record.locator(".otk-tool-toggle").first().press("ArrowRight");
        await expect(record.locator("[data-record-time]")).toHaveAttribute(
          "datetime",
          "2026-11-20T09:23:00.000Z",
        );
        await expect(record.locator("[data-record-time]")).toHaveText(
          /Nov 20, 2026.*1:23:00\.000 AM PST/,
        );
      }
      if (surface === "reconnect") {
        const server = page.locator(".otk-server-connection");
        await expect(server.locator(".otk-connection-status")).toHaveCount(0);
        await expect(server.locator(".otk-server-label")).toHaveText(
          "This server",
        );
        await expect(server.getByRole("img", { name: /reconnecting/i }))
          .toBeVisible();
        const lamp = await server.locator(".otk-connection-light")
          .boundingBox();
        const label = await server.locator(".otk-server-label").boundingBox();
        expect(
          Math.abs(lamp!.y + lamp!.height / 2 - label!.y - label!.height / 2),
        ).toBeLessThanOrEqual(0.5);
      }
      if (surface === "settings") {
        await expect(page.getByText("This server", { exact: true }))
          .toHaveCount(1);
        await expect(page.getByText("Reconnecting to OTK...", { exact: true }))
          .toHaveCount(0);
        await expect(
          page.locator(".otk-connection").getByRole("img", {
            name: /reconnecting/i,
          }),
        ).toBeVisible();
        await expect(
          page.getByText("Agent service reconnecting", { exact: true }),
        ).toHaveCount(0);
        await expect(page.getByText("reconnecting", { exact: true }))
          .toHaveCount(0);
      }
      if (surface === "footer") {
        await expect(
          page.locator(
            '.otk-message[data-message="reply"] .otk-failure-reason:visible',
          ),
        ).toHaveCount(1);
        await expect(page.locator(".otk-failure-time")).toHaveCount(0);
        await expect(
          page.locator(
            "[data-role=assistant] .otk-message-footer time[title]:visible",
          ),
        ).toHaveText([
          "1:16 AM",
          "1:23 AM",
        ]);
        await expect(
          page.locator(".otk-message-footer .otk-turn-time")
            .filter({ hasText: /^Time unknown$/ }),
        ).toBeVisible();
      }
      if (surface === "send") {
        const pending = page.locator('[data-message="unknown"]');
        const rejected = page.locator('[data-message="rejected"]');
        // D87: failure details are in the actual toast stack, exercised by the
        // send-loss browser case. The row keeps only its delivery witness.
        await expect(pending.locator(".otk-send-meta")).toHaveCount(0);
        await expect(rejected.locator(".otk-send-meta")).toHaveText("Not sent");
        await expect(page.locator(".otk-user-message .otk-failure-content"))
          .toHaveCount(0);
        const axes = await rejected.evaluate((el) => {
          const center = (selector: string) => {
            const rect = el.querySelector(selector)!.getBoundingClientRect();
            return rect.top + rect.height / 2;
          };
          return Math.abs(center("time") - center(".otk-send-meta"));
        });
        expect(axes).toBeLessThanOrEqual(1);
        const unknown = page.locator(
          '.otk-toast[data-note="operation/local/send-unknown"]',
        );
        await expect(unknown.locator(".otk-toast-title")).toContainText(
          "Checking whether sending prompt finished",
        );
        await expect(unknown.locator(".otk-toast-body")).toHaveText(
          "The server has not confirmed the outcome",
        );
        const rejectedToast = page.locator(
          '.otk-toast[data-note="operation/local/send-rejected"]',
        );
        await expect(rejectedToast.locator(".otk-toast-title")).toHaveText(
          "Sending prompt failed",
        );
        await expect(rejectedToast.locator(".otk-toast-body")).toHaveText(
          "The provider refused the request",
        );
        const messages = page.locator(
          '.otk-user-message[data-send-state="failed"]',
        );
        await expect(messages).toHaveCount(2);
        for (const message of await messages.all()) {
          await expect(message.locator(".otk-user-bubble")).toHaveText(
            "Keep the exact prompt while its outcome is checked.",
          );
          await expect(
            message.locator(
              ".otk-send-failure, .otk-failure-content, .otk-failure-signal",
            ),
          ).toHaveCount(0);
        }
        const edge = await rejected.evaluate((el) => ({
          bubble: el.querySelector(".otk-user-bubble")!.getBoundingClientRect()
            .right,
          status: el.querySelector(".otk-send-meta")!
            .getBoundingClientRect().right,
        }));
        expect(Math.abs(edge.bubble - edge.status)).toBeLessThanOrEqual(1);
      }
      if (surface === "icons") {
        await expect(
          page.locator(
            "[data-tool] > .otk-tree-node > .otk-tree-heading .otk-disclosure-lead svg",
          ),
        )
          .toHaveCount(6);
        await expect(page.locator(".otk-todos .otk-state-shape")).toHaveCount(
          4,
        );
        await expect(
          page.locator(".otk-state-shape text, .otk-disclosure-lead text"),
        ).toHaveCount(0);
        await expect(
          page.getByText(
            "Loading messages... 1m 5s / Worked for 1m 5s / Live work 1m 5s",
          ),
        ).toBeVisible();
        await expect(page.locator("time").filter({ hasText: ".107" }))
          .toHaveText(/Nov 20, 2026.*1:23:00\.107 AM PST/);
      }
      if (surface === "tree") {
        const fills = await page.locator(
          ".otk-tree-heading .otk-disclosure-icon rect",
        ).evaluateAll((elements) =>
          elements.map((el) => getComputedStyle(el).fill)
        );
        expect(fills.length).toBeGreaterThan(0);
        expect(fills.every((fill) => fill === "none")).toBe(true);
      }
      if (surface === "forms") {
        await page.getByRole("button", { name: "Kind: Alpha", exact: true })
          .click();
        await page.getByRole("button", { name: "Beta", exact: true }).press(
          "Enter",
        );
        await expect(
          page.getByRole("button", { name: "Kind: Beta", exact: true }),
        ).toBeFocused();
        await expect(page.locator("input[type=hidden][name=kind]")).toHaveValue(
          "beta",
        );
      }
    }
  }
});
