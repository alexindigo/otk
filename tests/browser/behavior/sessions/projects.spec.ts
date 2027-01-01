// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";
import { activity, visibleOnScreen } from "../../pages/sessions.ts";

test.describe("project catalog", () => {
  test.use({ profile: "contract-sessions-catalog" });
  test("sessions.project-switch-list-evidence", {
    tag: ["@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const { root } = await state.observe<{ root: string }>();
    const empty = root + "/projects/empty";
    const session = "tstv1-atmosphera";
    const populated =
      (await state.product("session.get", { sessionID: session })).directory;
    const open = (directory: string) =>
      page.locator(
        `[data-project=${JSON.stringify(directory)}] .otk-project-open`,
      ).click();
    const frames = await wire(page);
    const hold = (directory: string) =>
      frames.hold((frame, request) =>
        request?.params?.directory === directory &&
        (request.method === "navigation.default" ||
          request.method === "sessions.list") &&
        (frame.t === "request.result" || frame.t === "load.chunk")
      );
    const hero = page.locator(".otk-pane-hero");
    const loading = hero.and(page.locator('[data-signal="loading"]'));
    const rest = hero.and(page.locator('[data-signal="rest"]'));
    const start = rest.getByRole("status");
    const group = page.getByRole("heading", { name: "Discovered" });

    await page.goto(state.url);
    await expect(hero.getByRole("heading", { name: "Open Terminal Kit" }))
      .toBeVisible();
    await expect(hero.locator(".otk-pane-hero-context")).toHaveCount(0);
    await openSession(state, page, session);
    // The catalog can keep indexing after the first list is already reusable.
    await expect(page.locator(".otk-session-loading-row")).toHaveCount(0);
    hold(empty);
    await open(empty);
    await expect.poll(() =>
      frames.held.some(({ request }) => request?.method === "sessions.list")
    ).toBe(true);
    await expect(start).toHaveCount(0);
    await expect(hero.getByRole("heading", { name: "empty", exact: true }))
      .toBeVisible();
    await expect(loading.getByRole("status")).toHaveText("Loading sessions...");
    await expect(hero.locator(".otk-pane-hero-context")).toHaveText(empty);
    await expect(hero.getByRole("button")).toHaveCount(0);
    await expect(group).toHaveCount(0);
    const light = hero.locator(".otk-live-link-light");
    const plays = () =>
      light.evaluate((node) =>
        node.getAnimations().map((animation) => animation.playState)
      );
    await expect.poll(plays).toEqual(["running"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(plays).toEqual([]);
    await expect(light).toHaveCSS("visibility", "hidden");
    const field = hero.locator(".otk-live-link");
    const tint = await field.evaluate((el) =>
      getComputedStyle(el).backgroundColor
    );
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-animations-off",
      "",
    );
    await expect.poll(plays).toEqual([]);
    await expect(field).toHaveCSS("background-color", tint);
    await state.product("prefs.set", { key: "animationsOff", value: false });
    await expect.poll(plays).toEqual(["running"]);
    const set = async (theme: string, size: string, width: number) => {
      await page.setViewportSize({ width, height: 800 });
      await state.product("prefs.set", { key: "theme", value: theme });
      await setTextSize(state, page, size);
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await expect.poll(() =>
        page.locator("html").evaluate((html) =>
          getComputedStyle(html).getPropertyValue("--otk-scale").trim()
        )
      ).toBe(String(Number(size) / 100));
    };
    const themes = [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]];
    const settings = themes.flatMap(([theme, name]) =>
      [1280, 600].flatMap((width) =>
        ["150", "100"].map((size) => ({ theme, name, width, size }))
      )
    );
    const capture = async (state: string, width: number, name: string) => {
      await page.screenshot({
        path: info.outputPath(
          `${state}-${width === 1280 ? "wide" : "narrow"}-${name}.png`,
        ),
      });
    };
    await state.product("layout.patch", {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    await expect(hero.getByRole("button")).toHaveCount(0);
    const boxes = [];
    for (const { theme, name, width, size } of settings) {
      await set(theme, size, width);
      boxes.push((await hero.boundingBox())!);
      if (size === "100") {
        // Freeze only the captured animation frame, not the application's clock.
        await light.evaluate((el) => {
          const comet = el.getAnimations()[0];
          comet.pause();
          comet.currentTime = 1160;
        });
        try {
          await capture("loading", width, name);
        } finally {
          await light.evaluate((el) => el.getAnimations()[0].play());
        }
      }
    }
    frames.release();
    await expect(start).toHaveText(
      "No tasks yet. Create a task to start a session.",
    );
    await expect(
      hero.getByRole("button", { name: "New task", exact: true }),
    ).toBeVisible();
    await expect(hero.locator(".otk-pane-hero-context")).toHaveText(empty);
    await expect.poll(plays).toEqual([]);
    await expect(field).not.toHaveCSS("background-color", tint);
    for (const [i, { theme, name, width, size }] of settings.entries()) {
      await set(theme, size, width);
      const box = (await hero.boundingBox())!;
      for (const key of ["x", "width"] as const) {
        expect(Math.abs(box[key] - boxes[i][key])).toBeLessThanOrEqual(1);
      }
      expect(box.height).toBeGreaterThanOrEqual(boxes[i].height);
      if (size === "100") await capture("rest", width, name);
    }
    await set("otk-dark", "100", 1280);
    await state.product("layout.patch", {
      leftCollapsed: false,
      rightCollapsed: false,
    });

    hold(populated);
    await open(populated);
    await expect.poll(() =>
      frames.held.some(({ request }) =>
        request?.method === "navigation.default"
      )
    ).toBe(true);
    await expect(loading).toHaveCount(0);
    await expect(start).toHaveCount(0);
    frames.release();
    await expect(page).toHaveURL(new RegExp(`${session}$`));

    hold(empty);
    await open(empty);
    await expect.poll(() =>
      frames.held.some(({ request }) =>
        request?.method === "navigation.default"
      )
    ).toBe(true);
    await expect(start).toBeVisible();
    await expect(loading).toHaveCount(0);
    frames.release();
  });

  test("sessions.untasked-project-landing-and-scoped-progress", {
    tag: ["@load", "@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const id = "tstv1-discovered-finish";
    const { directory } = await state.product("session.get", { sessionID: id });
    const frames = await wire(page);
    await openSession(state, page, id);
    await page.keyboard.press("Control+k");
    await page.locator('[data-command="session.close"]').click();
    await expect(page).toHaveURL(/#project\//);

    const hero = page.locator('.otk-pane-hero[data-signal="rest"]');
    await expect(hero.getByRole("status")).toHaveText(
      "No active tasks yet. Create a task or open Discovered sessions.",
    );
    await expect(
      hero.getByRole("button", { name: "New task", exact: true }),
    ).toBeVisible();
    const openDiscovered = hero.getByRole("button", {
      name: "Open Discovered",
      exact: true,
    });
    await expect(openDiscovered).toBeVisible();

    frames.hold((frame) => frame.t === "digest.progress");
    const now = await page.evaluate(() => Date.now());
    const global = {
      generation: "project-landing-scope",
      phase: "summaries",
      eligible: 11,
      completed: 5,
      queued: 6,
      chunks: 1,
      messages: 5,
      activeMs: 0,
      started: now,
      advanced: now,
    };
    const local = {
      ...global,
      directory,
      eligible: 3,
      completed: 1,
      queued: 2,
    };
    const progress = page.locator(".otk-shell-progress");
    frames.fault({ t: "digest.progress", values: [global, local] });
    await expect(progress).toHaveText("Indexing sessions: 1 of 3");
    frames.fault({
      t: "digest.progress",
      values: [global, { ...local, phase: "ready", completed: 3, queued: 0 }],
    });
    await expect(progress).toHaveText("");

    await openDiscovered.click();
    await expect(page).toHaveURL(/\/discovered$/);
    await expect(
      page.getByRole("navigation", { name: "Discovered sessions", exact: true })
        .getByText("Unseen discovery", { exact: true }),
    ).toBeVisible();
  });

  test("sessions.project-catalog-discovery-activity-creation-and-collapse", {
    tag: ["@load", "@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const { root, entries } = await state.observe<
      { root: string; entries: { id: string; directory: string }[] }
    >();
    const row = (directory: string) =>
      page.locator(
        `.otk-project-row[data-project=${JSON.stringify(directory)}]`,
      );
    const empty = root + "/projects/empty",
      finished = root + "/projects/finished-discovery";
    await page.goto(state.url);
    // Session-bearing index-origin projects now belong to Active, not Discovered.
    await expect(page.locator(".otk-discovered-toggle")).toHaveAccessibleName(
      "Discovered projects, 1",
    );
    await expect(page.locator(".otk-discovered-toggle .otk-chrome-meta"))
      .toHaveText("1");
    await expect(row(root + "/projects/linked")).toHaveCount(0);
    await expect(
      row(empty).getByRole("img", { name: "No known activity", exact: true }),
    ).toBeVisible();
    await expect(row(entries[1].directory).locator(".otk-status-light"))
      .toHaveAttribute("data-state", "none");
    await expect(row(entries[1].directory)).toHaveAttribute(
      "data-group",
      "active",
    );
    await expect(row(empty)).toHaveAttribute("data-group", "discovered");
    expect(
      await page.locator(
        ".otk-inbox-scroll .otk-discovered-toggle, .otk-inbox-scroll .otk-inactive-toggle",
      ).evaluateAll((es) =>
        es.flatMap((e) =>
          Array.from(e.classList).filter((s) => s.endsWith("-toggle"))
        )
      ),
    ).toEqual(["otk-discovered-toggle", "otk-inactive-toggle"]);
    await openSession(state, page, "tstv1-atmosphera");
    await row(empty).locator(".otk-project-open").click();
    const inbox = (await state.product("inbox.get", {})).inbox;
    expect(
      inbox.projects.some((p) =>
        [empty, entries[1].directory].includes(p.directory)
      ),
    ).toBe(false);
    await row(entries[1].directory).locator(".otk-project-menu > button")
      .click();
    await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
      .click();
    await expect(row(entries[1].directory)).toHaveCount(0);
    expect(
      (await state.product("inbox.get", {})).inbox.projects.find((p) =>
        p.directory === entries[1].directory
      )?.inactive,
    ).toBe(true);
    await page.locator(".otk-discovered-toggle").click();
    await expect(page.locator(".otk-discovered-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await activity(state, "tstv1-atmosphera", "hold");
    await activity(state, "tstv1-globnotes", "thaw");
    await activity(state, "tstv1-discovered-finish", "hold");
    await activity(state, "tstv1-discovered-finish", "release");
    for (
      const directory of [entries[1].directory, entries[2].directory, finished]
    ) await visibleOnScreen(row(directory));
    await page.reload();
    await expect(page.locator(".otk-discovered-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(row(empty)).toHaveCount(0);
    for (
      const [directory, status] of [[entries[1].directory, "working"], [
        entries[2].directory,
        "blocked",
      ], [finished, "finished"]]
    ) {
      await expect(row(directory)).toHaveAttribute("data-rollup", status);
      await visibleOnScreen(
        row(directory).locator(`.otk-status-light[data-state=${status}]`),
      );
    }
    await openSession(state, page, "tstv1-atmosphera");
    await expect(page.locator("[data-tab=discovered]")).toBeVisible();
    await activity(state, "tstv1-atmosphera", "release");
    await page.locator(".otk-discovered-toggle").click();
    await expect(row(empty)).toBeVisible();
    // D71 (4d810f0f): in the compact rail Back/Forward stack above Search,
    // moving the viewport as a whole. Project markers and lamps must keep
    // their slots within it, not their absolute coordinates on the page.
    const positions = (selector: string) =>
      page.locator(".otk-inbox-scroll").locator(selector).evaluateAll((
        elements,
      ) =>
        elements.map((element) => {
          const box = element.getBoundingClientRect();
          const viewport = element.closest(".otk-inbox-scroll")!;
          const row = element.closest("[data-project]")!;
          return {
            project: row.getAttribute("data-project"),
            y: box.y + box.height / 2 - viewport.getBoundingClientRect().top,
          };
        })
      );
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
      // Rows are never lampless; discovered rows carry no evidence, so grey.
      await expect(
        page.locator(
          "[data-group=discovered] .otk-status-light:not([data-state=none])",
        ),
      ).toHaveCount(0);
      await expect(page.locator("[data-group=discovered] .otk-status-light"))
        .toHaveCount(
          await page.locator(".otk-project-row[data-group=discovered]").count(),
        );
      await page.screenshot({
        path: info.outputPath(`q1-${name}-column.png`),
        fullPage: true,
      });
      // Issue 2.116 moved the lamp into the shared sidebar row control.
      const markers = () =>
        positions(
          ".otk-project-row:not([data-inactive=true]) .otk-sidebar-lamp-action",
        );
      const column = await markers();
      expect(column.length).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Collapse projects", exact: true })
        .click();
      await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
        "data-collapsed",
        "true",
      );
      expect(await markers()).toEqual(column);
      // Rows are never lampless; discovered rows carry no evidence, so grey.
      await expect(
        page.locator(
          "[data-group=discovered] .otk-status-light:not([data-state=none])",
        ),
      ).toHaveCount(0);
      await expect(page.locator("[data-group=discovered] .otk-status-light"))
        .toHaveCount(
          await page.locator(".otk-project-row[data-group=discovered]").count(),
        );
      await page.screenshot({
        path: info.outputPath(`q1-${name}-rail.png`),
        fullPage: true,
      });
      await page.getByRole("button", { name: "Expand projects", exact: true })
        .click();
      await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
        "data-collapsed",
        "false",
      );
    }
    const lamps = () =>
      positions(".otk-project-row[data-inactive=false] .otk-status-light");
    const before = await lamps();
    expect(before.length).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Collapse projects", exact: true })
      .click();
    await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    expect(await lamps()).toEqual(before);
    await expect(
      row(empty).getByRole("img", { name: "No known activity", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Expand projects", exact: true })
      .click();
    await row(empty).locator(".otk-project-menu > button").click();
    await expect(page.getByRole("menuitem")).toHaveText([
      "New session",
      "Move up",
      "Move down",
      "Move to program...",
    ]);
    for (const name of ["Move up", "Move down"]) {
      await expect(page.getByRole("menuitem", { name })).toBeDisabled();
    }
    await page.getByRole("menuitem", { name: "New session" }).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await prompt(page, "Track this discovered project");
    await expect(row(empty)).toHaveAttribute("data-source", "tracked");
    expect(
      (await state.observe<{ entries: { directory: string }[] }>()).entries
        .some((e) => e.directory === empty),
    ).toBe(true);
    await openSession(state, page, "tstv1-atmosphera");
    await prompt(page, "Track this interaction");
    await expect(row(entries[1].directory)).toHaveAttribute(
      "data-source",
      "tracked",
    );
  });
});

test("sessions.project-scan-retires-disconnected-work-current-connection-add", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const directory = state.directory + "/scan-target";
  await mkdir(directory);
  // Use an independent project, not a nested scope coalesced into its checkout.
  await promisify(execFile)("git", ["init", "-b", "master", directory]);
  await state.product("projects.templates", { templates: [directory] });
  const frames = await wire(page);
  let holdWelcome = false;
  frames.hold((frame, request) =>
    (frame.t === "request.result" && request?.method === "projects.scan") ||
    holdWelcome
  );
  await page.goto(state.url);
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await expect.poll(() =>
    frames.held.filter((x) => x.request?.method === "projects.scan").length
  ).toBe(1);
  await expect(page.locator(".otk-template-paths")).toContainText(
    "Scanning directories...",
  );
  holdWelcome = true;
  frames.close();
  await expect.poll(() => frames.held.some((x) => x.frame.t === "welcome"))
    .toBe(true);
  await expect(page.locator("select[name=server] option:checked")).toHaveCount(
    0,
  );
  await expect(page.locator(".otk-template-paths")).not.toContainText(
    "Scanning directories...",
  );
  holdWelcome = false;
  for (let i = 0; i < frames.held.length;) {
    if (frames.held[i].request?.method !== "projects.scan") {
      frames.held.splice(i, 1)[0].deliver();
    } else i++;
  }
  await expect.poll(() =>
    frames.held.filter((x) => x.request?.method === "projects.scan").length
  ).toBe(2);
  frames.release();
  await expect(page.locator(".otk-template-paths button")).toHaveText(
    directory,
  );
  await page.locator(".otk-template-paths button").click();
  await page.locator("dialog[open] button[type=submit]").click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page).toHaveURL(/#project\//);
  await expect(page).not.toHaveURL(/\/new\//);
  await expect(page.locator(".otk-session-view")).toHaveCount(0);
  const hero = page.locator('.otk-pane-hero[data-signal="rest"]');
  await expect(hero.getByRole("status")).toHaveText(
    "No tasks yet. Create a task to start a session.",
  );
  await expect(
    hero.getByRole("button", { name: "New task", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator(
      `[data-project=${JSON.stringify(directory)}][data-source=tracked]`,
    ),
  ).toBeVisible();
  expect(
    (await state.product("inbox.get", {})).inbox.projects.some((p) =>
      p.directory === directory
    ),
  ).toBe(true);
  expect(
    (await state.observe<{ entries: { id: string; directory: string }[] }>())
      .entries.filter((e) => e.directory === directory),
  ).toHaveLength(0);
});
