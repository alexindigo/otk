// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../support/prompt.ts";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import {
  labelTextBounds,
  type TaskMarkerGeometry,
  taskMarkerGeometry,
} from "../../support/control-geometry.ts";
import { labels } from "./labels.ts";
import { fixedContent, workReply } from "./content.ts";
import { controlledRegion } from "../contracts/disclosure-contract.ts";
import { readyMenuBox } from "../pages/menus.ts";
import { expectOtkNotice } from "../pages/otk-notice.ts";
import { composerSettings } from "../pages/prompt-footer.ts";
import { openWork, revealAcquired } from "../pages/transcript.ts";
interface Inputs {
  state: TestState;
  page: Page;
  themes: { id: string }[];
  scenes: string;
  content: { sessionID: string };
  paint(theme: { id: string }): Promise<void>;
  shot(name: string): Promise<void>;
}
interface Checkboxes {
  controls: {
    width: number;
    height: number;
    line: number;
    padding: number;
    right: number;
    parentRight: number;
  }[];
  labels: {
    gap: number;
    centers: number;
    right: number;
    parentRight: number;
  }[];
  selects: {
    padding: number;
    right: number;
    parentRight: number;
    gap: number;
    centers: number;
    value: string;
  }[];
  tasks: TaskMarkerGeometry[];
}
async function frames(page: Page) {
  await page.evaluate(() =>
    document.fonts.ready.then(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    )
  );
}
const bounds = async (page: Page, selector: string) =>
  await page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  });
/** Layout stays relative to its owner while native input may scroll the viewport. */
const ownedBounds = (locator: Locator, owner: string) =>
  locator.evaluate((el, owner) => {
    const r = el.getBoundingClientRect();
    const origin = el.closest(owner)!.getBoundingClientRect();
    return [r.x - origin.x, r.y - origin.y, r.width, r.height];
  }, owner);
export async function remainder(
  { state, page, themes, scenes, content, paint, shot }: Inputs,
) {
  const scene = async (name: string) => {
    await page.goto(
      scenes + "/styles/?scene=" + name + "&server=" +
        encodeURIComponent(state.url),
    );
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  };
  await test.step("8/public-feedback-states", async () => {
    for (const theme of themes) {
      await scene("forms");
      await paint(theme);
      const before = await bounds(page, ".otk-form");
      const calls = Number(
        await page.locator("[data-form-calls]").getAttribute("data-form-calls"),
      );
      await page.locator("form").evaluate((el) => {
        (el as HTMLFormElement).requestSubmit();
        (el as HTMLFormElement).requestSubmit();
      });
      await expect(page.locator("[data-form-calls]")).toHaveAttribute(
        "data-form-calls",
        String(calls + 1),
      );
      await expect(
        page.locator(".otk-form [disabled],.otk-form [aria-disabled=true]"),
      ).toHaveCount(0);
      await expect(page.locator(".otk-form input").first()).toHaveJSProperty(
        "readOnly",
        true,
      );
      await expect(page.locator(".otk-form input").first()).toHaveValue("perf");
      expect(await bounds(page, ".otk-form")).toEqual(before);
      await shot(`public-form-pending-${theme.id}`);
      await page.evaluate("styleTest.feedback('error')");
      // D87: operation failures belong to Notifications; local constraint
      // failures still belong to their field in the form.
      const rejectedForm = () =>
        expectOtkNotice(page, {
          title: "Save task failed",
          reason: "OTK has no further details",
          kind: "error",
          lifetime: "sticky",
        });
      const notice = await rejectedForm();
      await expect(page.locator(".otk-form [role=alert]")).toHaveCount(0);
      expect(await bounds(page, ".otk-form")).toEqual(before);
      await expect(page.locator(".otk-form input").first()).toHaveJSProperty(
        "readOnly",
        false,
      );
      await shot(`public-form-error-${theme.id}`);
      await notice.close.click();
      const nameField = page.locator('.otk-form input[name="taskName"]');
      await nameField.fill("");
      await page.locator(".otk-form button[type=submit]").click();
      await expect(nameField).toHaveAttribute("aria-invalid", "true");
      await expect(nameField).toHaveAccessibleDescription(
        "Fill in this field.",
      );
      await expect(page.locator(".otk-form").getByRole("alert")).toHaveCount(1);
      await nameField.fill("perf");
      for (const name of ["notes", "kind"]) {
        await page.locator(".otk-form button[type=submit]").click();
        await expect(page.locator(".otk-form")).toHaveAttribute(
          "aria-busy",
          "true",
        );
        await expect(page.getByRole("status")).toBeFocused();
        await expect(page.locator("textarea[name=notes]")).toHaveJSProperty(
          "readOnly",
          true,
        );
        await expect(page.locator(".otk-select-value")).toHaveValue(
          "Alpha",
        );
        await page.evaluate(`styleTest.fieldFailure('${name}')`);
        const rejection = await rejectedForm();
        // Form marks the named rejected field for accessibility; D87 keeps
        // the operation reason in the toast, not in its field feedback.
        const field = page.locator(`[name=${name}]:not([type=hidden])`);
        await expect(field).toHaveAttribute("aria-invalid", "true");
        const description = await field.evaluate((el) => {
          const ids = el.getAttribute("aria-describedby")?.split(" ") ?? [];
          return {
            ids,
            errors: ids.map((id) =>
              document.getElementById(id)
            ).filter((e) => e?.getAttribute("role") === "alert").length,
          };
        });
        expect(description.errors).toBe(0);
        if (name === "notes") expect(description.ids).toContain("notes-help");
        expect(await bounds(page, ".otk-form")).toEqual(before);
        await expect(page.locator("textarea[name=notes]")).toHaveValue(
          "Keep this text",
        );
        await shot(`public-form-${name}-${theme.id}`);
        await rejection.close.click();
      }
      await scene("preference-feedback");
      await page.locator(`[data-theme-choice="${theme.id}"]`).click();
      await paint(theme);
      await page.setViewportSize({ width: 1280, height: 1000 });
      for (const name of ["theme", "keys"]) {
        const selector = `[data-preference-surface=${name}]`,
          surface = page.locator(selector),
          rect = await bounds(page, selector);
        await surface.getByRole("button", {
          name: name === "theme" ? "Save theme" : "Reset all shortcuts",
          exact: true,
        }).click();
        await expect(surface.getByRole("status")).toBeFocused();
        await expect(surface.locator("[disabled],[aria-disabled=true]"))
          .toHaveCount(0);
        await shot(`public-${name}-pending-${theme.id}`);
        await page.evaluate("styleTest.settlePreference()");
        const rejection = await expectOtkNotice(page, {
          title: name === "theme"
            ? "Saving theme failed"
            : "Saving keyboard shortcuts failed",
          reason: "OTK has no further details",
          kind: "error",
          lifetime: "sticky",
        });
        await expect(surface.getByRole("alert")).toHaveCount(0);
        expect(await bounds(page, selector)).toEqual(rect);
        await shot(`public-${name}-error-${theme.id}`);
        await rejection.close.click();
      }
      await scene("lists");
      await paint(theme);
      await page.evaluate("styleTest.holdMenu(true)");
      const menuTrigger = page.getByRole("button", {
        name: "Reactive list menu",
        exact: true,
      });
      await menuTrigger.click();
      const menu = page.locator(":popover-open").filter({
        has: page.getByRole("menu"),
      });
      const box = await readyMenuBox(menu, ["one", "two", "delete"]);
      const size = [box.width, box.height];
      await menu.locator('[data-context-command="list.one"]').focus();
      await page.keyboard.press("Enter");
      await expect(menu.getByRole("status")).toBeFocused();
      expect(
        await menu.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [r.width, r.height];
        }),
      ).toEqual(size);
      await expect(menu.locator("[disabled],[aria-disabled=true]")).toHaveCount(
        0,
      );
      expect(
        await menu.locator("[role=menuitem]").evaluateAll((els) =>
          els.filter((el) =>
            el.getClientRects().length &&
            getComputedStyle(el).visibility !== "hidden"
          ).length
        ),
      ).toBe(0);
      await shot(`public-menu-pending-${theme.id}`);
      await page.evaluate("styleTest.settleMenu(true)");
      // D87 restores the action and publishes the rejection to Notifications
      // rather than growing the menu with an inline failure row.
      await expect(menu.locator('[data-context-command="list.one"]'))
        .toBeFocused();
      await expect(menu.getByRole("alert")).toHaveCount(0);
      await expect(menu.getByRole("menuitem")).toHaveCount(3);
      expect(await menu.boundingBox()).toEqual(box);
      const rejection = await expectOtkNotice(page, {
        title: "one failed",
        reason: "OTK has no further details",
        kind: "error",
        lifetime: "sticky",
        inspectDetails: async (details) => {
          await expect(details).not.toContainText(/private SQL|\/secret\/path/);
        },
      });
      // Inspecting the notification Details is an outside action. Reopen the
      // menu for the paired frame after proving its original rejection state.
      await expect(menu).toHaveCount(0);
      await menuTrigger.click();
      await readyMenuBox(menu, ["one", "two", "delete"]);
      await shot(`public-menu-error-${theme.id}`);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await rejection.close.click();
      await expect(rejection.card).toHaveCount(0);
    }
  });
  await test.step("8/public-dialog-identity-and-project-failure", async () => {
    for (
      const [name, setup] of [["task", "dialogTest.task('Replacement task')"], [
        "dismissal",
        "dialogTest.probe('Replacement dismissal')",
      ], ["palette", "dialogTest.palette()"]]
    ) {
      await page.goto(
        scenes + "/dialog/?server=" + encodeURIComponent(state.url),
      );
      await page.locator("#origin").click();
      await page.evaluate(setup);
      if (name === "palette") {
        await page.locator('[data-command="consumer.action"]').click();
        await expect(page.locator("input[name=command-search]")).toHaveCount(0);
      }
      for (const theme of themes) {
        await paint(theme);
        if (name === "task") {
          await expect(page.locator("dialog[open] input")).toHaveValue(
            "Replacement task",
          );
        }
        if (name === "dismissal") {
          await expect(page.locator("dialog[open]")).toHaveAttribute(
            "aria-label",
            "Replacement dismissal",
          );
        }
        await shot(`public-dialog-${name}-${theme.id}`);
      }
      if (name === "task") {
        await page.locator(".otk-form button[type=submit]").click();
        await expect(page.locator(".otk-form")).toHaveAttribute(
          "aria-busy",
          "true",
        );
        const rect = await bounds(page, ".otk-form");
        for (const theme of themes) {
          await paint(theme);
          expect(await bounds(page, ".otk-form")).toEqual(rect);
          await shot(`public-task-pending-${theme.id}`);
        }
        await page.evaluate("dialogTest.finish()");
      }
    }
    await page.goto(
      scenes + "/context/?server=" + encodeURIComponent(state.url),
    );
    await page.locator("#mount-project-probe").click();
    for (const theme of themes) {
      await paint(theme);
      const trigger = page.locator("#project-probe .otk-project-menu > button");
      const project = page.locator("#project-probe [data-project]");
      const before = await project.boundingBox();
      expect(before).not.toBeNull();
      await trigger.focus();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("menu", {
        name: "Project menu for probe",
        exact: true,
      });
      const action = menu.getByRole("menuitem", {
        name: "Mark inactive",
        exact: true,
      });
      const feedback = project.locator(".otk-sidebar-row-feedback");
      await expect(feedback).toBeEmpty();
      await action.click();
      await expect(action).toBeFocused();
      // D87 moved the operation failure out of the row's feedback track.
      // Its owning alert must leave both the project frame and menu intact.
      await expect(menu.getByRole("alert")).toHaveCount(0);
      const notice = await expectOtkNotice(page, {
        title: "Mark inactive failed",
        reason: "OTK has no further details",
        kind: "error",
        lifetime: "sticky",
      });
      await expect(project.getByRole("alert")).toHaveCount(0);
      await expect(feedback).toBeEmpty();
      expect(await project.boundingBox()).toEqual(before);
      await trigger.click();
      await expect(action).toBeVisible();
      await shot(`public-project-error-${theme.id}`);
      await page.keyboard.press("Escape");
      // The shared action tooltip may open when focus returns to its trigger.
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await notice.close.click();
      await expect(notice.card).toHaveCount(0);
    }
  });
  await test.step("6/remaining-timestamp-type-and-window-contracts", async () => {
    await fixedContent(state, page, content.sessionID, "reading");
    await state.product("layout.patch", {
      leftCollapsed: false,
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(state.url + "/#/local/" + content.sessionID);
    const promptMessage = '[data-message="prompt"]';
    const replyMessage = '[data-message="reading"]';
    await revealAcquired(page, replyMessage);
    await page.locator(
      "[data-role=assistant] [data-reply-source] .otk-entity-pill",
    ).first()
      .scrollIntoViewIfNeeded();
    await revealAcquired(page, replyMessage + " .otk-message-footer");
    await page.mouse.move(1, 1);
    const reply = page.locator(replyMessage);
    // Code blocks now have their own actions; hover continuity is a contract
    // of the reply's footer, not of nested block controls.
    const footer = reply.locator(".otk-message-footer").filter({
      has: page.locator('[data-message-command="reply.copy"]'),
    });
    const actions = footer.locator(".otk-message-actions");
    // The nested source-pill clock can yield; the outcome clock owns this row.
    const outcome = ".otk-message-details > .otk-chrome-meta > time[title]";
    await expect(actions).toHaveCSS(
      "opacity",
      "1",
    );
    // Pointer actionability may scroll the viewport. Compare the article in its
    // owning flow so that exact equality measures layout, not reader position.
    const replyBounds = () => ownedBounds(reply, ".otk-message-flow");
    const fixed = await replyBounds();
    await footer.hover();
    await expect(footer.locator(outcome)).toBeVisible();
    expect(
      await footer.evaluate((footer, outcome) => {
        const a = footer.querySelector('[data-message-command="reply.copy"]')!
            .getBoundingClientRect(),
          b = footer.querySelector(outcome)!.parentElement!
            .getBoundingClientRect();
        return b.right <= a.left &&
          Math.abs(b.y + b.height / 2 - a.y - a.height / 2) < .5;
      }, outcome),
    ).toBe(true);
    await page.mouse.move(1, 1);
    await expect(reply).not.toHaveClass(/is-revealed/);
    await expect(actions).toHaveCSS(
      "opacity",
      "1",
    );
    expect(await replyBounds()).toEqual(fixed);
    for (const theme of themes) {
      await paint(theme);
      const selectors = [
        "html",
        ".otk-sidebar-title-text",
        replyMessage + " .otk-text p",
        replyMessage + " .otk-code pre",
        ".otk-prompt-input",
        // The visit label borrows ChromeMeta; connection frames aren't metadata.
        ".otk-project-visit",
      ];
      const read = async () => {
        const styles: string[][] = [];
        for (const selector of selectors) {
          // A text-size change can retire previously mounted transcript blocks.
          if (selector.startsWith(replyMessage)) {
            await revealAcquired(page, selector);
          }
          styles.push(
            await page.locator(selector).first().evaluate((el) => {
              const s = getComputedStyle(el);
              return [s.fontSize, s.lineHeight];
            }),
          );
        }
        return styles;
      };
      const baseline = await read();
      await page.locator("html").evaluate((el) => {
        const s = (el as HTMLElement).style;
        Object.entries({
          "--text-ui": "17px",
          "--text-meta": "19px",
          "--text-prose": "18px",
          "--line-ui": "26px",
          "--line-prose": "32px",
        }).forEach(([key, value]) => s.setProperty(key, value));
      });
      expect(await read()).toEqual([
        ["17px", "26px"],
        ["17px", "26px"],
        ["18px", "32px"],
        ["17px", "26px"],
        ["18px", "32px"],
        ["19px", "26px"],
      ]);
      expect(
        await page.evaluate(() => {
          const parent = document.createElement("span"),
            small = document.createElement("small");
          parent.style.fontSize = "5px";
          small.textContent = "Minimum";
          parent.append(small);
          document.body.append(parent);
          const value = getComputedStyle(small).fontSize;
          parent.remove();
          return value;
        }),
      ).toBe("12px");
      await shot(`type-scaled-${theme.id}`);
      await page.locator("html").evaluate((el) =>
        [
          "--text-ui",
          "--text-meta",
          "--text-prose",
          "--line-ui",
          "--line-prose",
        ].forEach((key) => (el as HTMLElement).style.removeProperty(key))
      );
      expect(await read()).toEqual(baseline);
      const footerClock =
        ".otk-message-details > .otk-chrome-meta > time[title]";
      await revealAcquired(page, `${replyMessage} ${footerClock}`);
      const clock = footer.locator(footerClock);
      await clock.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      await expect(clock).toHaveCSS("visibility", "visible");
      const rect = await clock.boundingBox();
      await clock.hover();
      const g = await clock.evaluate((el) => {
        const footer = el.closest(".otk-message-footer")!,
          t = el.getBoundingClientRect(),
          f = footer.getBoundingClientRect();
        return {
          title: el.getAttribute("title"),
          expected: new Date((el as HTMLTimeElement).dateTime).toLocaleString(
            undefined,
            { timeZoneName: "short" },
          ),
          contained: t.left >= f.left && t.right <= f.right,
          left: t.left,
          width: t.width,
          color: getComputedStyle(footer).color === getComputedStyle(el).color,
        };
      });
      expect(g.title).toBe(g.expected);
      expect(g.contained).toBe(true);
      expect(g.color).toBe(true);
      expect(Math.abs(g.left - rect!.x)).toBeLessThan(.5);
      expect(Math.abs(g.width - rect!.width)).toBeLessThan(.5);
      await shot(`timestamps-hover-${theme.id}`);
      for (const role of ["user", "assistant"]) {
        const message = role === "user" ? promptMessage : replyMessage;
        await revealAcquired(page, `${message} ${footerClock}`);
        const created = page.locator(`${message} ${footerClock}`);
        await created.scrollIntoViewIfNeeded();
        await created.hover();
        await expect(created).toHaveCSS("visibility", "visible");
        await shot(`timestamps-created-${role}-${theme.id}`);
        await page.mouse.move(1, 1);
        await expect(created).toHaveCSS("visibility", "visible");
      }
      await revealAcquired(page, promptMessage + " .otk-message-footer time");
      const ink = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        const color = (el: Element) => {
          ctx.clearRect(0, 0, 1, 1);
          const layers: Element[] = [];
          for (let n: Element | null = el; n; n = n.parentElement) {
            layers.unshift(n);
          }
          for (const n of layers) {
            ctx.fillStyle = getComputedStyle(n).backgroundColor;
            ctx.fillRect(0, 0, 1, 1);
          }
          ctx.fillStyle = getComputedStyle(el).color;
          ctx.fillRect(0, 0, 1, 1);
          return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3)
            .reduce((a, b) => a + b, 0);
        };
        return [
          color(document.querySelector(".otk-user-meta time")!),
          color(document.querySelector(".otk-user-bubble")!),
        ];
      });
      if (theme.id === "otk-dark") expect(ink[0]).toBeLessThan(ink[1]);
      else expect(ink[0]).toBeGreaterThan(ink[1]);
      await revealAcquired(page, replyMessage + " .otk-message-footer");
      const fork = reply.locator('[data-message-command="reply.fork"]');
      const forkBox = await ownedBounds(fork, ".otk-message-footer");
      await page.keyboard.press("Tab");
      for (const action of ["focus", "blur", "hover", "leave"]) {
        const control = reply.locator('[data-message-command="reply.copy"]');
        if (action === "focus") {
          await control.evaluate((el) =>
            (el as HTMLElement).focus({ preventScroll: true })
          );
        }
        if (action === "blur") {
          await promptBox(page).evaluate((el) =>
            (el as HTMLElement).focus({ preventScroll: true })
          );
        }
        if (action === "hover") await control.hover();
        if (action === "leave") await page.mouse.move(1, 1);
        await expect.poll(() =>
          clock.evaluate((el) => getComputedStyle(el).visibility === "visible")
        ).toBe(true);
        expect(await ownedBounds(fork, ".otk-message-footer")).toEqual(forkBox);
      }
      await revealAcquired(page, promptMessage);
      const copy = page.locator(
        '[data-role=user] [data-message-command="prompt.copy"]',
      ).first();
      await page.locator(".otk-user-bubble").first().scrollIntoViewIfNeeded();
      const slot = await ownedBounds(copy, ".otk-message-footer");
      await page.locator(".otk-user-bubble").first().focus();
      await expect(
        page.locator("[data-role=user] .otk-message-actions").first(),
      ).toHaveCSS("opacity", "1");
      expect(await ownedBounds(copy, ".otk-message-footer")).toEqual(slot);
      await page.context().grantPermissions([
        "clipboard-read",
        "clipboard-write",
      ]);
      await copy.click();
      expect(await ownedBounds(copy, ".otk-message-footer")).toEqual(slot);
      await state.product("prefs.set", { key: "timestamps", value: true });
      await expect.poll(() =>
        page.locator(".otk-message-footer time[title]").evaluateAll((els) =>
          els.length > 0 &&
          els.every((el) => getComputedStyle(el).visibility === "visible")
        )
      ).toBe(true);
      await shot(`timestamps-always-${theme.id}`);
      await state.product("prefs.set", { key: "timestamps", value: false });
      const bubble = page.locator(".otk-user-bubble").first();
      await bubble.scrollIntoViewIfNeeded();
      expect(
        await bubble.evaluate((el) => {
          const b = el.getBoundingClientRect(),
            lane = el.closest(".otk-message-flow")!.getBoundingClientRect();
          return b.width <= lane.width * .8 + .5 &&
            Math.abs(b.right - lane.right) < .5;
        }),
      ).toBe(true);
      const promptGeometry = await bubble.evaluate((el) => {
        const b = el.getBoundingClientRect(),
          t = el.querySelector(".otk-prose-paragraph")!.getBoundingClientRect();
        return {
          height: b.height,
          text: t.height,
          balanced: Math.abs((t.top - b.top) - (b.bottom - t.bottom)),
        };
      });
      expect(Math.abs(promptGeometry.height - 48)).toBeLessThanOrEqual(1);
      expect(promptGeometry.text).toBe(24);
      expect(promptGeometry.balanced).toBeLessThanOrEqual(1);
      await shot(`window-bubble-${theme.id}`);
      await frames(page);
    }
  });
  await test.step("8/native-controls-without-consumer-overrides", async () => {
    await page.goto(
      scenes + "/?scene=controls&server=" + encodeURIComponent(state.url),
    );
    await expect(page.locator("main")).toHaveAttribute("data-ready", "true");
    const compact = [
      "checkbox",
      "RADIO",
      "range",
      "color",
      "file",
      "button",
      "submit",
      "reset",
      "image",
    ];
    const labels = await page.evaluate<{ before: unknown; direct: unknown }>(
      `(()=>{const bounds=${labelTextBounds},field=document.querySelector('[data-compact="0"]'),span=field.nextElementSibling,text=document.createTextNode(span.textContent),before=bounds(field);span.replaceWith(text);const direct=bounds(field);text.replaceWith(span);return {before,direct}})()`,
    );
    expect(labels.direct).toEqual(labels.before);
    await page.locator("#native-reference").evaluate((el, compact) => {
      const root = el.attachShadow({ mode: "open" });
      compact.forEach((type, i) => {
        const label = document.createElement("label");
        Object.assign(label.style, {
          display: "flex",
          alignItems: "center",
          gap: "10px",
        });
        const input = document.createElement("input");
        input.type = type;
        input.dataset.native = String(i);
        if (type === "image") {
          input.alt = "Image";
          input.src =
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3C/svg%3E";
        }
        Object.assign(input.style, {
          font: "inherit",
          color: "inherit",
          boxSizing: "border-box",
        });
        const span = document.createElement("span");
        span.textContent = "Pick";
        label.append(input, span);
        root.append(label);
      });
    }, compact);
    for (const theme of themes) {
      await paint(theme);
      for (const width of [320, 920]) {
        await page.locator("[data-native-controls]").evaluate(
          (el, width) => (el as HTMLElement).style.width = width + "px",
          width,
        );
        const g = await page.locator("[data-native-controls]").evaluate(
          (el) => {
            const root = getComputedStyle(document.documentElement),
              shadow = el.querySelector("#native-reference")!.shadowRoot!,
              probe = document.createElement("div");
            probe.style.background = "var(--bg)";
            probe.style.border = "1px solid var(--muted)";
            document.body.append(probe);
            const paint = getComputedStyle(probe),
              bg = paint.backgroundColor,
              border = paint.borderTopColor;
            probe.remove();
            return {
              bg,
              border,
              color: root.color,
              font: root.fontFamily,
              hidden:
                el.querySelector("input[type=hidden]")!.getBoundingClientRect()
                  .width,
              fields: Array.from(el.querySelectorAll("[data-field]")).map(
                (e) => {
                  const c = getComputedStyle(e);
                  return {
                    width: e.getBoundingClientRect().width,
                    padding: parseFloat(c.paddingLeft),
                    bg: c.backgroundColor,
                    border: c.borderTopColor,
                    font: c.fontFamily,
                    color: c.color,
                  };
                },
              ),
              compact: Array.from(el.querySelectorAll("[data-compact]")).map(
                (e, i) => {
                  const r = e.getBoundingClientRect(),
                    row = e.parentElement!.getBoundingClientRect(),
                    label = e.nextElementSibling!.getBoundingClientRect(),
                    native = shadow.querySelector(`[data-native="${i}"]`)!,
                    n = native.getBoundingClientRect(),
                    nl = native.nextElementSibling!.getBoundingClientRect(),
                    c = getComputedStyle(e);
                  return {
                    width: r.width,
                    height: r.height,
                    nativeWidth: n.width,
                    nativeHeight: n.height,
                    nativeCenters: Math.abs(
                      n.y + n.height / 2 - nl.y - nl.height / 2,
                    ),
                    gap: label.left - r.right,
                    centers: Math.abs(
                      r.y + r.height / 2 - label.y - label.height / 2,
                    ),
                    right: label.right,
                    rowRight: row.right,
                    font: c.fontFamily,
                    color: c.color,
                  };
                },
              ),
            };
          },
        );
        for (const field of g.fields) {
          expect(field.width).toBe(width);
          expect(Math.abs(field.padding - 8)).toBeLessThan(.05);
          expect(field.bg).toBe(g.bg);
          expect(field.border).toBe(g.border);
          expect(field.font).toBe(g.font);
          expect(field.color).toBe(g.color);
        }
        for (const control of g.compact) {
          expect(Math.abs(control.width - control.nativeWidth)).toBeLessThan(
            .1,
          );
          expect(Math.abs(control.height - control.nativeHeight)).toBeLessThan(
            .1,
          );
          expect(control.gap).toBeGreaterThanOrEqual(10);
          expect(control.gap).toBeLessThanOrEqual(15);
          expect(Math.abs(control.centers - control.nativeCenters))
            .toBeLessThanOrEqual(.5);
          expect(control.right).toBeLessThanOrEqual(control.rowRight + .5);
          expect(control.font).toBe(g.font);
          expect(control.color).toBe(g.color);
        }
        expect(g.hidden).toBe(0);
        expect(
          await page.locator("#hidden-action,#hidden-group").evaluateAll(
            (els) =>
              els.map(
                (el) => [
                  getComputedStyle(el).display,
                  el.getClientRects().length,
                ],
              ),
          ),
        ).toEqual([["none", 0], ["none", 0]]);
        await shot(`native-controls-${width}-${theme.id}`);
      }
    }
  });
  await test.step("8/long-control-labels", async () => {
    // The Sessions sheet is wider than the inline panel. Keep the task long
    // enough to exercise real truncation in both layouts.
    const longName =
      "Review the complete dependency graph and every affected consumer " +
      "before applying the shared correction and validating the remaining changes";
    const failures = [
      {
        id: "failed",
        tool: "external",
        reason: "The requested dependency is unavailable.",
        label: "Inspect the complete dependency graph and every affected " +
          "consumer before applying the shared correction",
        preview: ".otk-work-tool-summary",
      },
      {
        id: "failed-path",
        tool: "read",
        reason: "The requested file is unavailable.",
        label:
          "/workspace/dependencies/complete-graph-and-every-affected-consumer/inspection.ts",
        preview: '.otk-work-run-preview > [title$="/inspection.ts"]',
      },
    ];
    await state.product("tasks.create", {
      directory: state.directory,
      name: longName,
      sessions: [content.sessionID],
    });
    const select = async (name: string) => {
      await fixedContent(state, page, content.sessionID, name);
    };
    const main = page.locator(".otk-main");
    const rail = page.locator(".otk-right-rail");
    const back = page.getByRole("button", {
      name: "Back to conversation",
      exact: true,
    });
    for (const theme of themes) {
      for (const width of [1280, 800]) {
        await select("labels");
        await paint(theme);
        await page.setViewportSize({ width, height: 800 });
        await state.product("layout.patch", {
          rightCollapsed: true,
          leftCollapsed: false,
          rightWidth: 320,
        });
        await expect(rail).toBeVisible();
        await expect(main).not.toHaveAttribute("inert");
        // D74 removed inline tool rows. The exact reply owns two compact
        // alerts, not the tool labels or their Details controls.
        const reply = await workReply(page, "labels");
        const alerts = reply.getByRole("alert");
        await expect(alerts).toHaveCount(failures.length);
        for (const { reason } of failures) {
          const alert = alerts.filter({ hasText: reason });
          await expect(alert).toBeVisible();
          const action = alert.getByRole("button", {
            name: "Show in Work log",
            exact: true,
          });
          await expect(action).toBeVisible();
          expect(
            await action.evaluate((el) => {
              const row = el.closest(".otk-failure-content")!,
                header = row.querySelector(".otk-failure-heading")!
                  .getBoundingClientRect(),
                r = row.getBoundingClientRect(),
                a = el.getBoundingClientRect();
              // The alert action is beside the heading; record Details go below.
              return header.right <= a.left + .5 && a.right <= r.right + .5 &&
                el.scrollWidth <= el.clientWidth;
            }),
            `compact alert action fits: ${reason}`,
          ).toBe(true);
        }
        await expect(reply.locator(".otk-tool-line, .otk-failure-details"))
          .toHaveCount(0);
        await labels(page);
        await shot(`labels-transcript-${width}-${theme.id}`);
        for (const name of ["Agent", "Model"]) {
          // 2.113: earlier scenes can leave less width for the long task.
          // Open the published full or folded settings, not its measuring copy.
          const settings = await composerSettings(page, [name]);
          const [trigger] = settings.pickers;
          const picker = (await controlledRegion(trigger)).and(
            page.locator(":popover-open"),
          );
          await trigger.click();
          const kind = name.toLowerCase();
          await expect(
            picker.locator(".otk-picker-option").first(),
          ).toBeVisible();
          await frames(page);
          await labels(page);
          if (kind === "agent") {
            // Shared action help is on the option; its child owns clipping.
            const name =
              "Review The Complete Dependency Graph And Every Affected Consumer";
            const option = picker.getByRole("button", { name, exact: true });
            await expect(option).toHaveAccessibleDescription(
              `Agent ${name} - use this agent for the next prompt.`,
            );
            const label = option.locator(".otk-picker-name > span");
            await expect(label).toHaveText(name);
            expect(
              await label.evaluate((el) =>
                el.scrollWidth > el.clientWidth &&
                getComputedStyle(el).textOverflow === "ellipsis"
              ),
            ).toBe(true);
          } else {
            expect(
              await picker.locator(".otk-picker-groups h3").evaluateAll(
                (els) =>
                  els.some((el) =>
                    el.getAttribute("title") === el.textContent &&
                    el.scrollWidth > el.clientWidth &&
                    getComputedStyle(el).textOverflow === "ellipsis"
                  ),
              ),
            ).toBe(true);
          }
          await shot(`labels-${kind}-${width}-${theme.id}`);
          await page.keyboard.press("Escape");
          await expect(picker).toHaveCount(0);
          await settings.close();
        }
        // The real run previews own the long summary/path; each Work record
        // still owns its failure alert and the Details track below its header.
        const work = await openWork(await workReply(page, "labels"));
        if (width === 800) {
          await expect(back).toBeVisible();
          await expect(main).toHaveAttribute("inert", "");
        }
        await expect(work.locator(".otk-tool-line.is-error")).toHaveCount(
          failures.length,
        );
        for (const { id, tool, reason, label, preview } of failures) {
          const run = work.locator(`[data-work-run="${id}"]`);
          const record = run.locator(`[data-tool="${tool}"]`);
          const summary = run.locator(preview);
          const alert = record.getByRole("alert");
          const details = alert.getByRole("button", {
            name: "Details",
            exact: true,
          });
          await expect(details).toBeVisible();
          await expect(summary).toHaveAttribute("title", label);
          await expect(summary).toHaveText(label);
          expect(
            await summary.evaluate((el) =>
              el.getBoundingClientRect().right <=
                el.parentElement!.getBoundingClientRect().right + .5 &&
              el.scrollWidth > el.clientWidth &&
              getComputedStyle(el).textOverflow === "ellipsis"
            ),
            `Work preview truncates: ${id}`,
          ).toBe(true);
          expect(
            await record.evaluate((row) => {
              const header = row.querySelector(".otk-tool-state")!
                  .getBoundingClientRect(),
                toggle = row.querySelector(".otk-tool-toggle")!,
                action = row.querySelector(".otk-failure-details")!,
                r = row.getBoundingClientRect(),
                e = toggle.getBoundingClientRect(),
                a = action.getBoundingClientRect();
              return e.right <= header.right + .5 && e.right <= r.right + .5 &&
                a.top >= e.bottom - .5 && a.right <= r.right + .5 &&
                toggle.scrollWidth <= toggle.clientWidth &&
                action.scrollWidth <= action.clientWidth;
            }),
            `Work Details fit below the trigger: ${id}`,
          ).toBe(true);
          const detail = await controlledRegion(details);
          await expect(detail).toBeHidden();
          await details.click();
          await expect(alert).toBeVisible();
          await expect(detail.locator(".otk-failure-detail-body"))
            .toBeVisible();
          await expect(detail).toContainText(reason);
          await labels(page);
          if (id === "failed") await shot(`labels-error-${width}-${theme.id}`);
          await details.click();
          await expect(detail).toBeHidden();
        }
        // Use the read record's real context target, not a transcript toggle.
        await work.locator('[data-work-run="failed-path"] .otk-tool-toggle')
          .click({ button: "right" });
        const menu = page.locator(":popover-open [role=menu]");
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: "Copy path" }))
          .toBeVisible();
        await labels(page);
        await shot(`labels-menu-${width}-${theme.id}`);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
        // Expanding the panel alone would keep Work selected. Select Sessions
        // explicitly, then leave the narrow sheet through its Back action.
        const sessions = page.getByRole("tab", {
          name: "Sessions",
          exact: true,
        });
        await sessions.click();
        await expect(sessions).toHaveAttribute("aria-selected", "true");
        const panel = await controlledRegion(sessions);
        await expect(panel).toHaveAccessibleName("Sessions");
        const group = panel.getByRole("heading", {
          name: longName,
          exact: true,
        });
        // The disclosure owns the title; its nested row label owns clipping.
        await expect(group.locator(".otk-disclosure-label")).toHaveAttribute(
          "title",
          longName,
        );
        const groupLabel = group.locator("[data-row-title]");
        await expect(groupLabel).toBeVisible();
        await labels(page);
        expect(
          await groupLabel.evaluate(
            (el, longName) =>
              el.textContent === longName &&
              el.scrollWidth > el.clientWidth &&
              getComputedStyle(el).textOverflow === "ellipsis" &&
              el.getBoundingClientRect().right <=
                el.parentElement!.getBoundingClientRect().right + .5,
            longName,
          ),
        ).toBe(true);
        await shot(`labels-panel-${width}-${theme.id}`);
        if (width === 800) await back.click();
        else {
          await page.getByRole("button", {
            name: "Collapse right panel",
            exact: true,
          }).click();
        }
        await expect(rail).toBeVisible();
        await expect(main).not.toHaveAttribute("inert");
        for (
          const [query, id, ready] of [
            ["Settings", "settings.open", ".otk-settings"],
            ["theme", "theme.open", ".otk-theme-choices"],
            ["Keyboard shortcuts", "help.keys", ".otk-keys-list"],
            ["Edit prompt", "prompt.editor", ".otk-editor"],
          ]
        ) {
          await page.keyboard.press("Control+k");
          await labels(page);
          await page.locator("input[name=command-search]").fill(query);
          await page.locator(`[data-command="${id}"]`).click();
          await expect(page.locator(ready)).toBeVisible();
          await labels(page);
          await shot(`labels-${id}-${width}-${theme.id}`);
          if (id === "settings.open") {
            await page.locator(".otk-settings .otk-view-header button").click();
          } else await page.keyboard.press("Escape");
        }
        for (const name of ["permission", "question"]) {
          await select("labels-" + name);
          await expect(page.locator(`.otk-${name}-dock`)).toBeVisible();
          await labels(page);
          await shot(`labels-${name}-${width}-${theme.id}`);
        }
      }
    }
  });
  await test.step("8/native-display-and-markdown-controls", async () => {
    await state.product("prefs.set", { key: "thinking", value: "hide" });
    await state.product("prefs.set", { key: "diffStyle", value: "auto" });
    await fixedContent(state, page, content.sessionID, "controls");
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const theme of themes) {
      await paint(theme);
      await page.locator(".otk-display-menu > button").click();
      const g = await page.evaluate<Checkboxes>(
        `(()=>{const bounds=${labelTextBounds};return {controls:[...document.querySelectorAll('.otk-display-menu input[type=checkbox]')].map(el=>{const r=el.getBoundingClientRect(),label=el.closest('label'),p=label.getBoundingClientRect();return {width:r.width,height:r.height,line:parseFloat(getComputedStyle(label).lineHeight),padding:parseFloat(getComputedStyle(el).paddingLeft),right:r.right,parentRight:p.right};}),labels:[...document.querySelectorAll('.otk-display-menu input[type=checkbox]')].map(el=>{const r=el.getBoundingClientRect(),t=el.closest('label').querySelector('.otk-control-label').getBoundingClientRect(),p=el.closest('label').getBoundingClientRect();return {gap:t.left-r.right,centers:Math.abs(r.y+r.height/2-t.y-t.height/2),right:t.right,parentRight:p.right};}),selects:[...document.querySelectorAll('.otk-display-menu .otk-select')].map(el=>{const trigger=el.querySelector('button'),r=trigger.getBoundingClientRect(),row=el.closest('.otk-preference-control'),t=row.querySelector(':scope > .otk-control-label').getBoundingClientRect(),p=row.getBoundingClientRect();return {padding:parseFloat(getComputedStyle(trigger).paddingLeft),right:r.right,parentRight:p.right,gap:r.left-t.right,centers:Math.abs(r.y+r.height/2-t.y-t.height/2),value:el.querySelector('input[type=hidden]').value};}),tasks:(${taskMarkerGeometry})()};})()`,
      );
      expect(g.controls.length).toBe(g.labels.length);
      expect(g.labels.length).toBeGreaterThan(0);
      for (const c of g.controls) {
        expect(c.width).toBeGreaterThan(0);
        expect(c.width).toBe(c.line);
        expect(c.height).toBeGreaterThan(0);
        expect(c.height).toBe(c.line);
        expect(c.padding).toBe(0);
        expect(c.right).toBeLessThanOrEqual(c.parentRight);
      }
      for (const l of g.labels) {
        expect(Math.abs(l.gap - 8)).toBeLessThanOrEqual(.05);
        expect(l.centers).toBeLessThanOrEqual(.5);
        expect(l.right).toBeLessThanOrEqual(l.parentRight + .5);
      }
      for (const s of g.selects) {
        expect(Math.abs(s.padding - 8)).toBeLessThan(.05);
        expect(Math.abs(s.gap - 8)).toBeLessThan(.05);
        expect(s.centers).toBeLessThanOrEqual(.5);
        expect(Math.abs(s.right - s.parentRight)).toBeLessThanOrEqual(.5);
      }
      // Thinking is the same saved hide/show preference, now projected as a
      // positive checkbox; its geometry is covered by the input checks above.
      expect(g.selects.map((s: { value: string }) => s.value)).toEqual([
        "auto",
      ]);
      const thinking = page.locator('.otk-display-menu input[name="thinking"]');
      await expect(thinking).toHaveAccessibleName("Expand thinking by default");
      await expect(thinking).not.toBeChecked();
      // Rule 3 supersedes disabled Markdown checkbox controls with named status images.
      expect(g.tasks.map((t) => t.label)).toEqual(["Not done", "Done"]);
      await expect(page.locator(".otk-text li > input")).toHaveCount(0);
      for (const task of g.tasks) {
        expect([task.tag, task.role, task.controls, task.tabIndex]).toEqual([
          "SPAN",
          "img",
          0,
          null,
        ]);
        expect([task.width, task.height]).toEqual([task.line, task.line]);
        for (const delta of task.centres) expect(delta).toBeLessThanOrEqual(.5);
      }
      expect(g.tasks.map((t) => t.text)).toEqual([
        "Unchecked task",
        "Checked task",
      ]);
      await shot(`native-checkboxes-${theme.id}`);
      await page.keyboard.press("Escape");
      await page.locator(".otk-settings-entry").click();
      await expect(page.locator('.otk-settings input[name="url"]'))
        .toBeVisible();
      const fields = await page.locator(".otk-settings input").evaluateAll((
        els,
      ) =>
        els.filter((el) =>
          ["text", "url"].includes((el as HTMLInputElement).type)
        ).map((el) => ({
          name: (el as HTMLInputElement).name,
          width: el.getBoundingClientRect().width,
          parent: el.parentElement!.getBoundingClientRect().width,
          padding: parseFloat(getComputedStyle(el).paddingLeft),
        }))
      );
      expect(fields.map((f) => f.name)).toEqual(["url", "label"]);
      fields.forEach((f) => {
        expect(f.width).toBe(f.parent);
        expect(Math.abs(f.padding - 8)).toBeLessThan(.05);
      });
      const notifications = await page.evaluate<
        {
          name: string;
          width: number;
          height: number;
          line: number;
          padding: number;
          gap: number;
          centers: number;
          fits: boolean;
        }[]
      >(`(()=>{return [...document.querySelectorAll('.otk-notification-settings input[type=checkbox]')].map(el=>{const label=el.closest('label'),r=el.getBoundingClientRect(),s=label.querySelector('.otk-control-label').getBoundingClientRect(),p=label.getBoundingClientRect();return {name:el.name,width:r.width,height:r.height,line:parseFloat(getComputedStyle(label).lineHeight),padding:parseFloat(getComputedStyle(el).paddingLeft),gap:s.left-r.right,centers:Math.abs(r.y+r.height/2-s.y-s.height/2),fits:s.right<=p.right+.5}})})()`);
      expect(notifications.map((c) => c.name)).toEqual([
        "notify.toast",
        "notify.os",
        "notify.sound",
        "notify.badge",
      ]);
      for (const c of notifications) {
        expect(c.width).toBeGreaterThan(0);
        expect(c.width).toBe(c.line);
        expect(c.height).toBeGreaterThan(0);
        expect(c.height).toBe(c.line);
        expect(c.padding).toBe(0);
        expect(Math.abs(c.gap - 8)).toBeLessThanOrEqual(.05);
        expect(c.centers).toBeLessThanOrEqual(.5);
        expect(c.fits).toBe(true);
      }
      await shot(`native-settings-controls-${theme.id}`);
      await page.locator(".otk-settings .otk-view-header button").click();
    }
  });
}
