// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, sendPrompt } from "../../pages/composer.ts";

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
  const input = prompt(page);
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
        const field = dock?.querySelector("textarea[name=prompt]");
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
  await page.locator(".otk-new-session").click();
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
        await state.product("prefs.set", { key: "textSize", value: size });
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
  await expect(input).toHaveValue("Draft kept across sessions");

  // A new tab lifetime has no create receipt. Its real page is the only
  // evidence for emptiness, even if the session's title is known immediately.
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
  await coldEmpty(() => page.reload());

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
