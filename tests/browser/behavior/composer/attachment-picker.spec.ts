// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";

for (const phase of ["initial-load", "reload", "focused", "after-editor"]) {
  test(`composer.attachment-picker-first-click-${phase}`, {
    tag: "@composer",
  }, async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Attachment picker",
    });
    await page.goto(`${state.url}/#/local/${session.id}`);
    const attach = page.getByRole("button", {
      name: "Attach files",
      exact: true,
    });
    if (phase === "reload") {
      await expect(attach).toBeVisible();
      await page.reload();
    } else if (phase === "focused") {
      await prompt(page).click();
      await expect(prompt(page)).toBeFocused();
    } else if (phase === "after-editor") {
      await page.getByRole("button", { name: "Edit prompt", exact: true })
        .click();
      const editor = page.getByRole("dialog", { name: "Edit prompt" });
      await expect(editor).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
    }

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5000 }),
      attach.click(),
    ]);
    await chooser.setFiles({
      name: "first-click.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("first-click attachment"),
    });
    await expect(
      page.locator(
        '.otk-prompt-pill button[aria-description$="first-click.txt"]',
      ),
    )
      .toBeVisible();
    await expect(prompt(page)).toBeFocused();
  });
}

test("composer.attachment-picker-first-click-through-toolbar-refit", {
  tag: "@composer",
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 690, height: 800 });
  await state.product("layout.patch", {
    leftCollapsed: false,
    rightCollapsed: true,
    leftWidth: 360,
  });
  await setTextSize(state, page, "150");
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Attachment picker in its fixed toolbar slot",
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  const attach = page.getByRole("button", {
    name: "Attach files",
    exact: true,
  });
  await expect(attach).toBeVisible();
  await expect(page.locator("html")).toHaveCSS("--otk-scale", "1.5");
  const column = page.getByRole("separator", { name: "Project column width" });
  await expect(column).toHaveAttribute("aria-valuenow", "360");
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const { x, y } = await attach.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();

  // Widen the composer from its leading edge while the pointer is down. The
  // trailing fixed slot still owns the release; the settings can refit alone.
  await state.product("layout.patch", { leftWidth: 280 });
  await expect(column).toHaveAttribute("aria-valuenow", "280");
  expect(
    await attach.evaluate(async (el, { x, y }) => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const hit = document.elementFromPoint(x, y);
      return {
        hit: el.contains(hit),
        box: el.getBoundingClientRect().toJSON(),
        target: hit?.outerHTML.slice(0, 300),
      };
    }, { x, y }),
  ).toMatchObject({ hit: true });

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 5000 }),
    page.mouse.up(),
  ]);
  await chooser.setFiles([]);
  await expect(prompt(page)).toBeFocused();
  await expect(page.getByRole("button", { name: "More actions", exact: true }))
    .toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach files", exact: true }))
    .toBeVisible();
});

const chooserTest = isolatedTest.extend({ profile: "composer-pickers" });

chooserTest("composer.attachment-picker-preserves-local-gesture", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Local chooser gesture",
  });
  const other = await state.native<{ id: string }>("/session", "POST", {
    title: "Other composer",
  });
  await state.product("prefs.set", {
    key: "keymap",
    value: { "prompt.attach": "Ctrl+Shift+U" },
  });
  // Observe the invocation of the real DOM method, not just whether Chromium
  // happens to keep transient activation alive after an async hop.
  await page.addInitScript(() => {
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type === "file") {
        const event = globalThis.event;
        performance.mark("composer-file-input-click", {
          detail: {
            event: event?.type ?? null,
            trusted: event?.isTrusted ?? false,
            nested: !!event?.eventPhase,
          },
        });
        if (document.documentElement.hasAttribute("data-chooser-probe")) return;
      }
      click.call(this);
    };
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const attach = page.getByRole("button", {
    name: "Attach files",
    exact: true,
  });
  // An outer JS stack prevents a queued microtask from passing this check.
  // Suppress the real chooser for this diagnostic dispatch only.
  const synchronous = await attach.evaluate(async (button) => {
    document.documentElement.setAttribute("data-chooser-probe", "");
    try {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const count = performance.getEntriesByName("composer-file-input-click")
        .length;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return count;
    } finally {
      document.documentElement.removeAttribute("data-chooser-probe");
    }
  });
  expect(synchronous).toBe(1);
  const model = page.locator(".otk-model-picker > button");
  const marks = () =>
    page.evaluate(() =>
      performance.getEntriesByName("composer-file-input-click").map((entry) =>
        (entry as PerformanceMark).detail
      )
    );
  const opens = async (gesture: () => Promise<void>, event = "click") => {
    const before = (await marks()).length;
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5000 }),
      gesture(),
    ]);
    await chooser.setFiles([]);
    expect((await marks()).slice(before)).toEqual([
      { event, trusted: true, nested: true },
    ]);
  };
  await model.click();
  await expect(page.locator(".otk-model-picker :popover-open")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".otk-model-picker :popover-open")).toHaveCount(0);
  await opens(() => attach.click());

  const catalog = (action: "hold" | "release") =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      target: "model-catalog",
      action,
    });
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "catalog.chunk" && frame.directory === state.directory &&
      frame.kind === "models" && frame.last
    )
  ).toBe(true);
  const cursor = frames.received.length;
  await catalog("hold");
  try {
    await expect.poll(() =>
      frames.received.slice(cursor).some((frame) =>
        frame.t === "catalog.snapshot" &&
        (frame.catalog as { values?: { models?: { state: string } } })
            ?.values?.models?.state === "digesting"
      )
    ).toBe(true);
    await opens(() => attach.click());
  } finally {
    await catalog("release");
  }

  const firstButton = await attach.elementHandle();
  // Switch within the same page to exercise the component's unmount lifetime.
  await page.evaluate((id) => location.hash = `/local/${id}`, other.id);
  await expect(page).toHaveURL(new RegExp(`${other.id}$`));
  await expect.poll(() => firstButton!.evaluate((node) => node.isConnected))
    .toBe(false);
  await page.evaluate((id) => location.hash = `/local/${id}`, session.id);
  await expect(page).toHaveURL(new RegExp(`${session.id}$`));
  for (let i = 0; i < 10; i++) await opens(() => attach.click());
  await attach.focus();
  await opens(() => page.keyboard.press("Enter"));
  await attach.focus();
  await opens(() => page.keyboard.press("Space"));
  await prompt(page).focus();
  await opens(() => page.keyboard.press("Control+Shift+U"), "keydown");
});
