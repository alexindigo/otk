// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test.use({ profile: "messages-forms", viewport: { width: 1280, height: 800 } });
const tags = { tag: ["@sessions", "@menus", "@contracts", "@isolated"] };

test("sessions.layout-retains-local-choice-on-save-failure", tags, async ({
  isolatedState: state,
  page,
}) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Layout persistence failure",
  });
  await wire(
    page,
    (frame) =>
      frame.method === "layout.patch"
        ? { ...frame, params: { ...frame.params, leftCollapsed: "invalid" } }
        : frame,
  );
  await openSession(state, page, id);
  const rail = page.locator('aside[data-side="left"]');
  await page.getByRole("button", { name: "Collapse projects", exact: true })
    .click();
  await expect(rail).toHaveAttribute("data-collapsed", "true");
  await expect(page.getByText("Saving layout failed", { exact: true }))
    .toBeVisible();
  await expect(rail).toHaveAttribute("data-collapsed", "true");
  // A later explicit write from another actor applies even when it writes the
  // same value the server had before the rejected local save.
  await state.product("layout.patch", { leftCollapsed: false });
  await expect(rail).toHaveAttribute("data-collapsed", "false");
});

test(
  "sessions.layout-own-echo-never-reverts-and-another-tab-applies",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Layout echo ordering",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const rail = page.locator('aside[data-side="left"]');
    await expect(rail).toHaveAttribute("data-collapsed", "false");

    const saves = () =>
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "layout.patch" &&
        typeof frame.params?.leftCollapsed === "boolean"
      ).map(({ frame }) => frame);
    frames.hold((frame) => frame.t === "prefs");
    await page.getByRole("button", { name: "Collapse projects", exact: true })
      .click();
    await expect(rail).toHaveAttribute("data-collapsed", "true");
    await expect.poll(() => frames.held.length).toBe(1);
    await page.getByRole("button", { name: "Expand projects", exact: true })
      .click();
    await expect(rail).toHaveAttribute("data-collapsed", "false");
    expect(saves().map((frame) => frame.params?.leftCollapsed)).toEqual([true]);

    // Capture intervening mutations, including changes that occur and revert
    // within one frame. The first actual change must come from the other tab.
    await rail.evaluate((el) => {
      const values: (string | null)[] = [];
      Object.assign(el, { layoutChanges: values });
      new MutationObserver((records) => {
        for (const [at, record] of records.entries()) {
          const next = at + 1 < records.length
            ? records[at + 1].oldValue
            : el.getAttribute("data-collapsed");
          if (record.oldValue !== next) values.push(next);
        }
      }).observe(el, {
        attributes: true,
        attributeFilter: ["data-collapsed"],
        attributeOldValue: true,
      });
    });
    frames.release();

    const secondEcho = () =>
      frames.received.some((frame) => {
        const publication = frame as unknown as Extract<
          import("@otk/protocol").ServerFrame,
          { t: "prefs" }
        >;
        const key = saves()[1]?.ref?.key;
        return frame.t === "prefs" && !!key &&
          publication.layoutCommits?.fields.leftCollapsed?.request?.key ===
            key &&
          publication.prefs.shellLayout.leftCollapsed === false;
      });
    await expect.poll(secondEcho).toBe(true);
    expect(saves().map((frame) => frame.params?.leftCollapsed)).toEqual([
      true,
      false,
    ]);
    await expect(rail).toHaveAttribute("data-collapsed", "false");
    expect(await rail.evaluate((el) => Reflect.get(el, "layoutChanges")))
      .toEqual([]);

    const other = await page.context().newPage();
    try {
      await other.goto(`${state.url}/#/local/${id}`);
      await other.getByRole("button", {
        name: "Collapse projects",
        exact: true,
      })
        .click();
      await expect(rail).toHaveAttribute("data-collapsed", "true");
      expect(await rail.evaluate((el) => Reflect.get(el, "layoutChanges")))
        .toEqual(["true"]);
    } finally {
      await other.close();
    }
  },
);
