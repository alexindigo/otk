// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import {
  expectPrompt,
  promptBox,
  selectionOffsets,
} from "../../support/prompt.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { sendPrompt } from "../../pages/composer.ts";
import { newSessionInTask } from "../../pages/crumbs.ts";

test("sessions.empty-composer-centres-and-docks-without-remounting", {
  tag: ["@sessions", "@composer", "@visual"],
}, async ({ state, page }, info) => {
  const previous = await state.native<{ id: string }>("/session", "POST", {
    title: "Previous conversation",
  });
  const traffic = await wire(page);
  await state.product("tasks.create", {
    directory: state.directory,
    name: "podman",
    sessions: [previous.id],
  });
  await openSession(state, page, previous.id, {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  const pane = page.locator("section.otk-session-view");
  const input = promptBox(page);
  const old = await input.elementHandle();
  const holdPage = () =>
    traffic.hold((frame, request) =>
      (frame.t === "request.result" &&
        request?.method === "session.messages") ||
      (frame.t === "load.chunk" &&
        (frame.data as { kind?: string }).kind === "message-page")
    );
  holdPage();
  const first = page.evaluate(async (old) => {
    return await new Promise<{ above: number; below: number }>((resolve) => {
      const frame = () => {
        const pane = document.querySelector("section.otk-session-view");
        const dock = pane?.querySelector(".otk-composer-dock");
        const field = dock?.querySelector(".otk-prompt-input");
        if (!pane || !dock || !field || field === old) {
          requestAnimationFrame(frame);
          return;
        }
        const bounds = pane.getBoundingClientRect(),
          composer = dock.getBoundingClientRect();
        resolve({
          above: composer.top - bounds.top,
          below: bounds.bottom - composer.bottom,
        });
      };
      requestAnimationFrame(frame);
    });
  }, old);
  await newSessionInTask(page).click();
  const gaps = await first;
  try {
    expect.soft(gaps.above, "first painted frame has free space")
      .toBeGreaterThan(0);
    expect.soft(
      Math.abs(gaps.above - gaps.below),
      "first painted frame with the page still held",
    )
      .toBeLessThanOrEqual(1);
    await expect.soft(pane).toHaveClass(/\bis-empty\b/);
    await expect.soft(pane.locator(".otk-pane-hero")).toHaveCount(0);
  } finally {
    traffic.release();
  }
  await expect(pane).toHaveClass(/\bis-empty\b/);
  await expect(pane.locator(".otk-empty")).toHaveCount(0);

  const discard = pane.getByRole("region", { name: "Message destination" })
    .getByRole("button", { name: "Discard", exact: true });
  await expect.soft(discard).toBeVisible();
  const textboxTop = () =>
    input.evaluate((field) => field.getBoundingClientRect().top);
  const originalTop = await textboxTop();
  await input.press("L");
  expect.soft(Math.abs(await textboxTop() - originalTop)).toBeLessThan(1);
  await input.fill("Let's start");
  expect.soft(Math.abs(await textboxTop() - originalTop)).toBeLessThan(1);
  await expect.soft(
    page.getByText("Unsent draft session", { exact: true }),
  ).toHaveCount(0);
  await input.fill("");
  expect(Math.abs(await textboxTop() - originalTop)).toBeLessThan(1);

  const dock = pane.locator(".otk-composer-dock");
  const geometry = () =>
    dock.evaluate((dock) => {
      const pane = dock.parentElement!.getBoundingClientRect(),
        bounds = dock.getBoundingClientRect(),
        route = dock.querySelector(".otk-composer-target")!
          .getBoundingClientRect(),
        frame = dock.querySelector(".otk-composer")!.getBoundingClientRect();
      return {
        above: bounds.top - pane.top,
        below: pane.bottom - bounds.bottom,
        inset: route.left - frame.left,
        left: frame.left - pane.left,
        right: pane.right - frame.right,
      };
    });
  for (
    const [theme, name] of [
      ["otk-dark", "dark"],
      ["otk-light", "linen"],
      ["otk-light-stone", "stone"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    for (const [width, layout] of [[1280, "wide"], [600, "narrow"]] as const) {
      await page.setViewportSize({ width, height: 800 });
      for (const size of ["150", "100"]) {
        await setTextSize(state, page, size);
        await expect.poll(() =>
          page.locator("html").evaluate((html) =>
            getComputedStyle(html).getPropertyValue("--otk-scale").trim()
          )
        ).toBe(String(Number(size) / 100));
        const { above, below } = await geometry();
        expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
      }
      await input.focus();
      await page.screenshot({
        path: info.outputPath(`empty-${layout}-${name}.png`),
      });
    }
  }
  const emptyURL = page.url();
  await input.fill("Draft kept across sessions");
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${previous.id}$`));
  await page.goForward();
  await expect(page).toHaveURL(emptyURL);
  await expect(pane).toHaveClass(/\bis-empty\b/);
  await expectPrompt(input, "Draft kept across sessions");

  // Reloading an unsent client-side draft restores the centered empty composer
  // directly with zero native session reads; line 179 covers coldEmpty for an
  // existing native empty session.
  const coldEmpty = async (open: () => Promise<unknown>) => {
    holdPage();
    try {
      await open();
      await expect(pane.locator(".otk-pane-hero")).toHaveAttribute(
        "data-signal",
        "loading",
      );
      await expect(pane).not.toHaveClass(/\bis-empty\b/);
      await expect.poll(() => traffic.held.length).toBeGreaterThan(0);
      expect(Math.abs((await geometry()).below)).toBeLessThanOrEqual(1);
    } finally {
      traffic.release();
    }
    await expect(pane).toHaveClass(/\bis-empty\b/);
    await expect.poll(async () => {
      const { above, below } = await geometry();
      return Math.abs(above - below);
    }).toBeLessThanOrEqual(1);
  };
  const messagesBeforeReload = traffic.sent.filter(({ frame }) =>
    frame.method === "session.messages"
  ).length;
  await page.reload();
  await expect(page).toHaveURL(emptyURL);
  await expect(pane).toHaveClass(/\bis-empty\b/);
  await expectPrompt(input, "Draft kept across sessions");
  expect(
    traffic.sent.filter(({ frame }) => frame.method === "session.messages")
      .length,
  ).toBe(messagesBeforeReload);

  await state.queue(["First reply"]);
  await input.fill("Hello from the centred composer");
  const was = await input.elementHandle();
  const centred = await geometry();
  await sendPrompt(page);
  await expect(pane).not.toHaveClass(/\bis-empty\b/);
  await expect(
    page.locator('[data-role="user"]').filter({
      hasText: "Hello from the centred composer",
    }),
  ).toBeVisible();
  await expect.poll(async () => Math.abs((await geometry()).below))
    .toBeLessThanOrEqual(1);
  const docked = await geometry();
  expect(docked.inset).toBeCloseTo(centred.inset, 0);
  expect(Math.abs(docked.left - centred.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(docked.right - centred.right)).toBeLessThanOrEqual(1);
  expect(await input.evaluate((now, before) => now === before, was)).toBe(true);
  await expect(input).toBeFocused();
  await page.screenshot({ path: info.outputPath("sent-narrow-stone.png") });
  await expect(page.getByText("First reply", { exact: true })).toBeVisible();

  const existing = await state.native<{ id: string }>("/session", "POST", {
    title: "Existing empty conversation",
  });
  await coldEmpty(() => page.goto(`${state.url}/#/local/${existing.id}`));
});

test("sessions.empty-composer-yields-to-a-visible-terminal-and-recentres", {
  tag: ["@sessions", "@composer", "@terminal"],
}, async ({ state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Empty session with a terminal",
  });
  await openSession(state, page, session.id);

  const pane = page.getByRole("region", { name: "Session", exact: true });
  const input = promptBox(page);
  const composer = pane.locator(".otk-composer-dock");
  const terminal = pane.getByRole("region", { name: "Terminal", exact: true });
  const canvas = terminal.locator("canvas");
  const centred = () =>
    composer.evaluate((dock) => {
      const pane = dock.parentElement!.getBoundingClientRect();
      const bounds = dock.getBoundingClientRect();
      return Math.abs((bounds.top - pane.top) - (pane.bottom - bounds.bottom));
    });

  await expect(pane).toHaveClass(/\bis-empty\b/);
  await expect.poll(centred).toBeLessThanOrEqual(1);
  const original = await input.elementHandle();
  await input.focus();
  const focus = await input.evaluateHandle((field) => {
    const state = { blurred: false };
    field.addEventListener("blur", () => state.blurred = true, { once: true });
    return state;
  });
  for (const draft of ["", "Keep this draft and caret"]) {
    await input.fill(draft);
    const caret = draft ? 5 : 0;
    await page.keyboard.press("Home");
    for (let offset = 0; offset < caret; offset++) {
      await page.keyboard.press("ArrowRight");
    }
    expect(await selectionOffsets(input)).toEqual([caret, caret]);
    const sameComposer = async () => {
      await expectPrompt(input, draft);
      expect(await input.evaluate((now, before) => now === before, original))
        .toBe(true);
      expect(await selectionOffsets(input)).toEqual([caret, caret]);
      await expect(input).toBeFocused();
      expect(await focus.jsonValue()).toEqual({ blurred: false });
    };

    const toggle = (name: string) =>
      composer.getByRole("button", { name, exact: true }).click();
    await toggle("Open terminal");
    await expect(terminal).toBeVisible();
    await expect(canvas).not.toHaveAttribute("aria-label", "Terminal output");
    await expect(pane).not.toHaveClass(/\bis-empty\b/);
    await expect.poll(() =>
      composer.evaluate((dock) => {
        const session = dock.parentElement!;
        const content = session.querySelector(".otk-session-content")!
          .getBoundingClientRect();
        const pane = session.getBoundingClientRect();
        const bounds = dock.getBoundingClientRect();
        const terminal = session.querySelector(".otk-terminal")!
          .getBoundingClientRect();
        return {
          docked: Math.abs(pane.bottom - bounds.bottom) <= 1,
          split: Math.abs(terminal.height - content.height / 2) <= 2,
        };
      })
    ).toEqual({ docked: true, split: true });
    const height = (await canvas.boundingBox())!.height;
    expect(height, "base-size terminal canvas, not half of the centring track")
      .toBeGreaterThanOrEqual(176);
    console.log(`EMPTY-SESSION-TERMINAL-CANVAS ${height}px`);
    await sameComposer();
    if (!draft) {
      await page.screenshot({
        path: info.outputPath("terminal-empty-wide-dark.png"),
      });
    }

    await toggle("Hide terminal");
    await expect(terminal).toHaveCount(0);
    await expect(pane).toHaveClass(/\bis-empty\b/);
    await expect.poll(centred).toBeLessThanOrEqual(1);
    await sameComposer();
    if (draft) {
      await page.screenshot({
        path: info.outputPath("terminal-closed-draft-wide-dark.png"),
      });
    }
  }
});
