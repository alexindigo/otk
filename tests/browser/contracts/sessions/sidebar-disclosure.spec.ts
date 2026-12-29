// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { activity } from "../../pages/sessions.ts";
import { disclosureArrows } from "../disclosure-contract.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

/** The outgoing paint of a list header that has no program above it. */
function standaloneStem(button: Element) {
  const heading = button.closest(".otk-tree-heading")!;
  const lower = heading.querySelector(
    ":scope > .otk-tree-junction .otk-tree-lower",
  )!;
  const style = getComputedStyle(lower);
  const box = button.querySelector(".otk-disclosure-icon svg")!
    .getBoundingClientRect();
  const stem = lower.getBoundingClientRect();
  return {
    turns: heading.querySelectorAll(".otk-tree-branch-turn").length,
    painted: style.backgroundImage !== "none" ||
      parseFloat(style.borderInlineStartWidth) > 0,
    axisDelta: Math.abs(
      box.x + box.width / 2 - stem.x - stem.width / 2,
    ),
    topDelta: Math.abs(stem.top - box.bottom),
    bottomDelta: Math.abs(
      stem.bottom - heading.getBoundingClientRect().bottom,
    ),
  };
}

test.describe("sidebar disclosure intent", () => {
  test.use({ profile: "contract-sessions-worktrees" });
  test("projects.disclosure-mouse-immediate-held-save-keyboard-and-reload", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    const { root, entries } = await state.observe<
      { root: string; entries: { directory: string }[] }
    >();
    const directory = entries[0].directory;
    const row = (path: string) =>
      page.locator(`.otk-project-row[data-project=${JSON.stringify(path)}]`);
    const frames = await wire(page);
    await page.goto(state.url);
    const parent = row(directory).locator(
      "xpath=ancestor::section[contains(@class,'otk-tree-node')][1]",
    );
    const toggle = parent.locator(
      ":scope > .otk-tree-heading .otk-tree-toggle",
    );
    const before = page.url();
    frames.hold((frame, request) =>
      frame.t === "prefs" || request?.method === "layout.project"
    );
    const pointer = await toggle.locator("svg").evaluate((svg) => {
      const box = svg.getBoundingClientRect();
      return document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
      )?.closest("button")?.classList.contains("otk-tree-toggle");
    });
    expect(pointer).toBe(true);
    await toggle.locator("svg").click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(row(root + "/worktrees/feature-two")).toHaveCount(0);
    await expect(row(root + "/worktrees/feature-one")).toHaveCount(0);
    await expect(parent.locator(".otk-archived-toggle")).toHaveCount(0);
    await expect(row(directory)).toHaveAttribute("data-rollup", "working");
    expect(page.url()).toBe(before);
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
    await toggle.press("ArrowRight");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(row(root + "/worktrees/feature-two")).toBeVisible();
    // An old acknowledgement and preference frame cannot replace the newer choice.
    frames.release();
    await expect.poll(async () =>
      (await state.product("prefs.get", {})).shellLayout.projectCollapsed
        ?.[JSON.stringify(["local", directory])]
    ).toBe(false);
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await activity(state, "tstv1-worktree-1", "hold");
    await toggle.click();
    await expect(row(root + "/worktrees/feature-two")).toHaveCount(0);
    await expect(row(root + "/worktrees/feature-one")).toHaveCount(0);
    await expect(row(directory)).not.toHaveAttribute("data-rollup", "none");
    await toggle.click();
    await expect(row(root + "/worktrees/feature-one")).toBeVisible();
    await expect(row(root + "/worktrees/feature-two")).toBeVisible();
    await info.attach("sidebar-dispatch", {
      body: JSON.stringify({
        pointer,
        requests: frames.sent.filter((r) =>
          r.frame.method === "layout.project"
        ),
        held: frames.received.filter((f) => f.t === "prefs"),
      }),
      contentType: "application/json",
    });
  });

  test("projects.disclosure-refusal-is-local-and-retries-captured-intent", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    const { entries } = await state.observe<
      { entries: { directory: string }[] }
    >();
    let refuse = true;
    let saves = 0;
    const refusals = new Set<string>();
    await page.routeWebSocket("**/ws", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = parseWsTestFrame(message);
        if (frame.t === "request" && frame.method === "layout.project") {
          saves++;
          if (refuse) {
            refusals.add(frame.ref.key);
            frame.params.collapsed = "refused";
          }
        }
        server.send(JSON.stringify(frame));
      });
      server.onMessage((message) => {
        const frame = parseWsTestFrame(message);
        if (refusals.has(frame.ref?.key)) {
          const failure = frame.t === "request.rejected"
            ? frame.error
            : frame.t === "request.result" && !frame.outcome.ok
            ? frame.outcome.error
            : undefined;
          // Supply a producer-authored public reason on the real refusal envelope.
          if (failure) {
            failure.facts = {
              ...failure.facts,
              reason: "The project layout is not valid.",
            };
          }
        }
        socket.send(JSON.stringify(frame));
      });
    });
    await page.goto(state.url);
    const parent = page.locator(
      `.otk-project-row[data-project=${JSON.stringify(entries[0].directory)}]`,
    ).locator("xpath=ancestor::section[contains(@class,'otk-tree-node')][1]");
    const toggle = parent.locator(
      ":scope > .otk-tree-heading .otk-tree-toggle",
    );
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const feedback = page.locator(".otk-toast[data-note^='operation/']").filter(
      {
        has: page.locator("[aria-label*='The project layout is not valid.']"),
      },
    );
    await expect(feedback).toBeVisible();
    await expect(feedback).toContainText("The project layout is not valid.");
    const geometry = await parent.evaluate((node) => {
      const toggle = node.querySelector(
        ":scope > .otk-tree-heading .otk-tree-toggle",
      )!.getBoundingClientRect();
      const row = node.querySelector(
        ":scope > .otk-tree-heading .otk-sidebar-row-main",
      )!.getBoundingClientRect();
      const lamp = node.querySelector(
        ":scope > .otk-tree-heading .otk-status-light",
      )!.getBoundingClientRect();
      return {
        delta: Math.abs(
          toggle.y + toggle.height / 2 - lamp.y - lamp.height / 2,
        ),
        height: row.height,
      };
    });
    expect(geometry.delta).toBeLessThanOrEqual(1);
    expect(geometry.height).toBe(32);
    await expect(
      page.locator(".otk-inbox-footer .otk-feedback-status[role=alert]"),
    ).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath("wp15-save-refusal.png"),
      fullPage: true,
    });
    refuse = false;
    await feedback.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(async () =>
      (await state.product("prefs.get", {})).shellLayout.projectCollapsed
        ?.[JSON.stringify(["local", entries[0].directory])]
    ).toBe(true);
    await expect(feedback).toHaveCount(0);
    expect(saves).toBe(2);
  });
});

test.describe("sidebar row-level presentation", () => {
  test.use({ profile: "contract-sessions-removed" });
  test("projects.compact-archive-and-inactive-share-disclosure-intent", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    await state.product("layout.patch", { leftCollapsed: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(state.url);
    const archive = page.locator(".otk-archived-toggle");
    const inactive = page.locator(".otk-inactive-toggle");
    for (const scale of ["100", "125", "150"] as const) {
      await setTextSize(state, page, scale);
      await expect.poll(() =>
        page.locator("html").evaluate((html) =>
          Number(getComputedStyle(html).getPropertyValue("--otk-scale"))
        )
      ).toBe(Number(scale) / 100);
      await page.keyboard.press("Tab");
      await archive.focus();
      await expect(archive).toBeFocused();
      await expect(archive).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("ArrowRight");
      await expect(archive).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("ArrowLeft");
      await expect(archive).toHaveAttribute("aria-expanded", "false");
      await expect(archive).toBeFocused();
      const geometry = await archive.evaluate((button) => {
        const row = button.closest(".otk-tree-heading")!
          .getBoundingClientRect();
        const box = button.querySelector(".otk-disclosure-icon svg")!
          .getBoundingClientRect();
        const lamp = button.querySelector(".otk-lamp-body")!
          .getBoundingClientRect();
        const inner = button.getBoundingClientRect();
        const center = (rect: DOMRect) => rect.left + rect.width / 2;
        return {
          lampDelta: Math.abs(center(lamp) - center(row)),
          iconGapDelta: Math.abs(
            (lamp.left - box.right) - (box.left - inner.left),
          ),
          iconToLamp: lamp.left - box.right,
          iconOnControl: button.contains(
            document.elementFromPoint(center(box), box.y + box.height / 2),
          ),
        };
      });
      expect(geometry.lampDelta).toBeLessThanOrEqual(1);
      expect(geometry.iconGapDelta).toBeLessThanOrEqual(1);
      expect(geometry.iconToLamp).toBeGreaterThan(0);
      expect(geometry.iconOnControl).toBe(true);
    }
    for (
      const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`compact-archive-focus-150-${name}.png`),
        fullPage: true,
      });
    }
    await archive.click();
    await expect(archive).toHaveAttribute("aria-expanded", "true");
    await expect(archive).toBeFocused();
    expect((await state.product("prefs.get", {})).shellLayout.leftCollapsed)
      .toBe(true);
    await expect(
      page.locator(".otk-project-row[data-project-archived=true]").first(),
    )
      .toBeVisible();
    await expect(
      page.locator(".otk-project-row[data-project$='/archived-tree']"),
    ).toHaveCount(0);
    await inactive.press("ArrowRight");
    await expect(
      page.locator(".otk-project-row[data-project$='/archived-tree']"),
    ).toBeVisible();
    await inactive.press("ArrowLeft");
    await disclosureArrows(inactive, false);
    await state.product("layout.patch", { leftCollapsed: false });
    await expect(archive).toHaveAttribute("aria-expanded", "true");
    await expect(inactive).toHaveAttribute("aria-expanded", "false");
  });
  test("projects.sidebar-meta-and-project-only-artwork-three-themes", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    const { root, entries } = await state.observe<
      { root: string; entries: { directory: string }[] }
    >();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(state.url);
    await page.locator(".otk-archived-toggle").click();
    await page.locator(".otk-inactive-toggle").click();
    const parent = page.locator(
      `.otk-project-row[data-project=${JSON.stringify(entries[0].directory)}]`,
    );
    await expect(parent.locator(".otk-project-avatar")).toHaveCount(0);
    await expect(parent.locator(".otk-sidebar-icon")).toHaveCount(0);
    await expect(parent.locator(".otk-sidebar-title-text")).toHaveText(
      "Fixture project",
    );
    const archiveGuide = await page.locator(".otk-archived-toggle")
      .evaluate((button) => {
        const heading = button.closest(".otk-tree-heading")!;
        const tree = heading.closest(".otk-project-tree")!;
        const parentBox = tree.querySelector(
          ".otk-tree-heading > .otk-tree-trigger-slot svg",
        )!.getBoundingClientRect();
        const guide = heading.querySelector(
          ":scope > .otk-tree-lanes > .otk-tree-lane:last-child",
        )!.getBoundingClientRect();
        return Math.abs(
          parentBox.x + parentBox.width / 2 - guide.x - guide.width / 2,
        );
      });
    expect(archiveGuide).toBeLessThanOrEqual(1);
    for (const name of ["feature-one", "feature-two", "archived-tree"]) {
      await expect(
        page.locator(
          `.otk-project-row[data-project=${
            JSON.stringify(root + "/worktrees/" + name)
          }] .otk-project-avatar`,
        ),
      ).toHaveCount(0);
      await expect(
        page.locator(
          `.otk-project-row[data-project=${
            JSON.stringify(root + "/worktrees/" + name)
          }] .otk-sidebar-title-text`,
        ),
      ).toHaveText(name);
    }
    // D79: use a grey worktree as the ChromeMeta reference, not the working parent.
    const reference = page.locator(
      `.otk-project-row[data-project=${
        JSON.stringify(root + "/worktrees/feature-two")
      }]`,
    );
    await expect(reference).toHaveAttribute("data-rollup", "none");
    for (
      const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
        "otk-light-stone",
        "stone",
      ]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      const visit = await reference.locator(".otk-project-visit")
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return { font: style.fontSize, color: style.color };
        });
      const values = await page.locator(
        ".otk-archived-toggle, .otk-inactive-toggle, .otk-discovered-toggle",
      ).evaluateAll((headers) =>
        headers.map((header) => {
          const meta = header.querySelector(".otk-chrome-meta")!;
          const label = header.querySelector(".otk-control-label")!;
          const m = meta.getBoundingClientRect(),
            l = label.getBoundingClientRect();
          const style = getComputedStyle(meta);
          return {
            text: meta.textContent,
            font: style.fontSize,
            color: style.color,
            centerDelta: Math.abs(m.y + m.height / 2 - l.y - l.height / 2),
          };
        })
      );
      expect(values.length).toBeGreaterThanOrEqual(2);
      for (const value of values) {
        expect(value.text).toMatch(/^\d+$/);
        expect(value.font).toBe(visit.font);
        expect(value.color).toBe(visit.color);
        expect(value.centerDelta).toBeLessThanOrEqual(1);
      }
      await page.screenshot({
        path: info.outputPath(`wp15-sidebar-${name}.png`),
        fullPage: true,
      });
    }
  });
});

test.describe("sidebar branch topology cases", () => {
  test.use({ profile: "contract-sessions-sidebar" });
  test(
    "projects.sidebar-empty-required-archive-only-missing-root-mixed-large",
    {
      tag: ["@sessions", "@contracts"],
    },
    async ({ isolatedState: state, page }) => {
      const { root } = await state.observe<{ root: string }>();
      await page.goto(state.url);
      const row = (path: string) =>
        page.locator(`.otk-project-row[data-project=${JSON.stringify(path)}]`);
      const branch = (mode: string) =>
        row(`${root}/sidebar/${mode}`).locator(
          "xpath=ancestor::section[contains(@class,'otk-tree-node')][1]",
        );
      const toggle = (mode: string) =>
        branch(mode).locator(":scope > .otk-tree-heading .otk-tree-toggle");
      await expect(row(`${root}/sidebar/empty`)).toBeVisible();
      await expect(toggle("empty")).toHaveCount(0);
      await toggle("all-required").click();
      for (let n = 0; n < 2; n++) {
        await expect(
          row(`${root}/sidebar/all-required-child-${n}`),
        ).toHaveCount(0);
      }
      await expect(row(`${root}/sidebar/all-required`)).not.toHaveAttribute(
        "data-rollup",
        "none",
      );
      await toggle("all-required").click();
      for (let n = 0; n < 2; n++) {
        await expect(row(`${root}/sidebar/all-required-child-${n}`))
          .toBeVisible();
      }
      const archive = branch("archive-only")
        .locator("xpath=parent::div[@data-project-root]")
        .locator(".otk-archived-toggle");
      await expect(archive)
        .toBeVisible();
      await toggle("archive-only").click();
      await expect(archive)
        .toHaveCount(0);
      await toggle("archive-only").click();
      await archive.click();
      await expect(row(`${root}/sidebar/archive-only-child-0`)).toBeVisible();
      await expect(row(`${root}/sidebar/missing-root-child-0`)).toBeAttached();
      await expect(
        row(`${root}/sidebar/missing-root-child-0`).locator(
          ".otk-project-avatar",
        ),
      ).toHaveCount(0);
      await toggle("large").click();
      await expect(row(`${root}/sidebar/large-child-0`)).toHaveCount(0);
      await toggle("large").press("ArrowRight");
      await expect(row(`${root}/sidebar/large-child-39`)).toBeAttached();
      await page.locator(".otk-inactive-toggle").click();
      await expect(row(`${root}/sidebar/mixed-child-1`)).toBeAttached();
      await expect(
        row(`${root}/sidebar/mixed-child-1`).locator(".otk-project-avatar"),
      ).toHaveCount(0);
    },
  );
});

test.describe("discovered disclosure", () => {
  test.use({ profile: "contract-sessions-catalog" });
  test("projects.discovered-reloads-latest-unconfirmed-choice", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    await state.product("layout.patch", { discoveredCollapsed: true });
    await page.goto(state.url);
    const header = page.getByRole("button", { name: /Discovered projects/ });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    let beforeReload = true;
    frames.hold((frame, request) =>
      beforeReload && (frame.t === "prefs" ||
        (frame.t === "request.result" && request?.method === "layout.patch" &&
          request.params?.discoveredCollapsed === false))
    );
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() =>
      frames.held.some(({ request }) =>
        request?.params?.discoveredCollapsed === false
      )
    ).toBe(true);
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    const closingSaves = () =>
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "layout.patch" &&
        frame.params?.discoveredCollapsed === true
      ).length;
    expect(closingSaves()).toBe(0);
    expect(
      (await state.product("prefs.get", {})).shellLayout.discoveredCollapsed,
    ).toBe(false);
    beforeReload = false;
    await page.reload();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect.poll(closingSaves).toBe(1);
    await expect.poll(async () =>
      (await state.product("prefs.get", {})).shellLayout.discoveredCollapsed
    ).toBe(true);
  });

  test("projects.standalone-headers-hang-their-stem-from-the-box", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(state.url);
    for (const name of ["discovered", "inactive"]) {
      const toggle = page.locator(`.otk-${name}-toggle`);
      for (const open of [false, true]) {
        await toggle.press(open ? "ArrowRight" : "ArrowLeft");
        await expect(toggle).toHaveAttribute("aria-expanded", String(open));
        const stem = await toggle.evaluate(standaloneStem);
        expect(stem.turns).toBe(0);
        expect(stem.painted, `${name} open=${open}`).toBe(open);
        if (!open) continue;
        expect(stem.axisDelta).toBeLessThanOrEqual(1);
        expect(stem.topDelta).toBeLessThanOrEqual(1);
        expect(stem.bottomDelta).toBeLessThanOrEqual(1);
      }
    }
  });

  test("projects.discovered-immediate-intent-and-shared-count-meta", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    await page.goto(state.url);
    const header = page.locator(".otk-discovered-toggle");
    await expect(header).toHaveAttribute("aria-expanded", "true");
    const text = await header.locator(".otk-chrome-meta").textContent();
    expect(text).toMatch(/^\d+$/);
    await expect(header).toHaveAccessibleName(`Discovered projects, ${text}`);
    await disclosureArrows(header, true);
    frames.hold((frame, request) =>
      frame.t === "prefs" || request?.method === "layout.patch"
    );
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(
      page.locator(
        ".otk-discovered-projects .otk-project-row[data-rollup=none]",
      ),
    ).toHaveCount(0);
    frames.release();
    await expect.poll(async () =>
      (await state.product("prefs.get", {})).shellLayout.discoveredCollapsed
    ).toBe(true);
    await page.reload();
    await expect(header).toHaveAttribute("aria-expanded", "false");
  });
});
