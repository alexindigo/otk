// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { activity, viewByUrl, visibleOnScreen } from "../../pages/sessions.ts";

test.use({ profile: "contract-sessions-worktrees" });
test("sessions.project-default-reads-its-open-worktree-task-member", {
  tag: ["@sessions", "@projects", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  const directory = state.directory;
  const sessionID = "tstv1-worktree-1", closed = "tstv1-otk";
  const task = await state.product("tasks.create", {
    directory,
    name: "Task on the main checkout",
    sessions: [sessionID, closed],
  });
  for (const id of [sessionID, "tstv1-worktree-0"]) {
    await state.product("sessions.opened", { sessionID: id, opened: true });
  }
  await state.product("sessions.opened", { sessionID: closed, opened: false });
  const stream = await wire(page);
  for (const preferred of [undefined, sessionID]) {
    await test.step(
      preferred ? "remembered member" : "open fallback",
      async () => {
        await page.goto("about:blank");
        await state.product("layout.location", {
          sidecarId: "local",
          directory,
          ...(preferred ? { sessionID: preferred } : {}),
        });
        await page.goto(state.url);
        const start = stream.sent.length;
        await page.locator(
          `.otk-project-row[data-project=${
            JSON.stringify(directory)
          }] .otk-project-open`,
        ).click();
        const requests = () =>
          stream.sent.slice(start).map(({ frame }) => frame);
        const navigation = () =>
          requests().find(({ method }) => method === "navigation.default")
            ?.params;
        await expect.poll(() => navigation()?.directory).toBe(directory);
        expect(navigation()?.preferred).toBe(preferred);
        await expect.soft(page).toHaveURL(new RegExp(`${sessionID}$`));
        await expect.soft(page.locator(`[data-tab=${JSON.stringify(task.id)}]`))
          .toHaveAttribute("aria-selected", "true");
        await expect.soft(
          page.getByRole("region", { name: "Transcript", exact: true }),
        ).toHaveAttribute("aria-busy", "false");
        // The fixture also supervises a busy session; count reads of the
        // selected member, not unrelated background transcript demand.
        const reads = requests().filter(({ method, params }) =>
          method === "session.messages" && params?.sessionID === sessionID
        );
        expect.soft(reads.map(({ params }) => ({
          sessionID: params?.sessionID,
          before: params?.before,
        }))).toEqual([{ sessionID, before: undefined }]);
      },
    );
  }
});

test("sessions.worktree-hierarchy-leaf-archive-auto-return-and-rail-geometry", {
  tag: ["@sessions", "@projects", "@attention", "@visual", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  const { root, entries } = await state.observe<
    { root: string; entries: { id: string; directory: string }[] }
  >();
  const canonical = entries[0].directory;
  const one = root + "/worktrees/feature-one",
    two = root + "/worktrees/feature-two",
    archived = root + "/worktrees/archived-tree";
  const row = (directory: string) =>
    page.locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`);
  await page.goto(state.url);
  await expect(row(one)).toHaveAttribute("data-rollup", "working");
  await expect(row(canonical)).toHaveAttribute("data-rollup", "working");
  await expect(row(two)).toHaveAttribute("data-rollup", "none");
  await expect(row(one)).toHaveAttribute("data-project-parent", canonical);
  const sessionMap = page.getByRole("button", {
    name: "Session map",
    exact: true,
  });
  await row(one).locator(".otk-project-open").click();
  await visibleOnScreen(sessionMap);
  await expect(row(one + "/src")).toHaveCount(0);
  await expect(row(one)).toHaveClass(/is-selected/);
  await expect(page.locator(".otk-tab-open").filter({ hasText: "Nested task" }))
    .toBeVisible();
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightView: "sessions",
  });
  await expect(page.locator(".otk-project-sessions")).toHaveAttribute(
    "data-session-project",
    one,
  );
  await visibleOnScreen(
    page.locator(".otk-project-sessions [data-session=tstv1-worktree-0]"),
  );
  await visibleOnScreen(
    page.locator(".otk-project-sessions [data-session=tstv1-worktree-task]"),
  );
  await page.locator(".otk-tab-open").filter({ hasText: "Nested task" })
    .click();
  await expect(page).toHaveURL(/tstv1-worktree-task$/);
  await expect(row(one)).toHaveClass(/is-selected/);
  expect(
    (await state.product("tasks.list", { directory: one + "/src" }))[0]
      .directory,
  ).toBe(one + "/src");
  await sessionMap.click();
  await page.reload();
  await expect(row(one)).toHaveClass(/is-selected/);
  await expect(row(one + "/src")).toHaveCount(0);
  await visibleOnScreen(sessionMap);
  await page.locator(".otk-inactive-toggle").click();
  await expect(row(archived)).toHaveAttribute("data-inactive", "true");
  // 6ca4d662: the checkout inherits the native project label, not its basename.
  await expect(row(canonical).locator(".otk-sidebar-title-text")).toHaveText(
    "Fixture project",
  );
  await expect(row(archived).locator(".otk-sidebar-title-qualifier"))
    .toHaveText(
      "Fixture project",
    );
  for (
    const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.locator(".otk-inactive-toggle").click();
    await expect(row(archived)).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`v6a-${name}-active.png`),
      fullPage: true,
    });
    await page.locator(".otk-inactive-toggle").click();
    const geometry = await page.locator(".otk-project-row[data-project-repo]")
      .evaluateAll((rows) =>
        rows.map((row) => {
          const box = row.getBoundingClientRect();
          const name = row.querySelector(".otk-sidebar-title-text")!
            .getBoundingClientRect();
          const light = row.querySelector(".otk-status-light")!
            .getBoundingClientRect();
          return {
            directory: row.getAttribute("data-project"),
            x: name.x,
            height: box.height,
            center: box.y + box.height / 2,
            light: light.y + light.height / 2,
            markerX: light.x + light.width / 2,
          };
        })
      );
    const parent = geometry.find((r) => r.directory === canonical)!;
    const first = geometry.find((r) => r.directory === one)!;
    const second = geometry.find((r) => r.directory === two)!;
    // Hierarchy aligns marker axes; project-only artwork can extend its label.
    expect(first.markerX).toBeGreaterThan(parent.markerX);
    expect(first.x).toBe(second.x);
    for (const r of geometry) {
      expect(Math.abs(r.center - r.light)).toBeLessThanOrEqual(1);
      expect(r.height).toBe(32);
    }
    await page.screenshot({
      path: info.outputPath(`v6a-${name}-inactive.png`),
      fullPage: true,
    });
    await page.locator(".otk-project-inbox").screenshot({
      path: info.outputPath(`review-${name}-column.png`),
    });
    // Back/Forward plan, 4d810f0f: the collapsed header adds a vertical
    // control stack. Its height is not part of tree or row alignment.
    const centerInList = () =>
      row(one).locator(".otk-status-light").evaluate(
        (element) => {
          const lamp = element.getBoundingClientRect();
          const list = element.closest(".otk-inbox-scroll")!
            .getBoundingClientRect();
          return lamp.y + lamp.height / 2 - list.y;
        },
      );
    const centers = await centerInList();
    await page.getByRole("button", { name: "Collapse projects", exact: true })
      .click();
    await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await visibleOnScreen(
      row(one).locator(".otk-status-light[data-state=working]"),
    );
    await visibleOnScreen(sessionMap);
    expect(await centerInList()).toBe(centers);
    await page.screenshot({
      path: info.outputPath(`v6a-${name}-rail.png`),
      fullPage: true,
    });
    await page.locator(".otk-project-inbox").screenshot({
      path: info.outputPath(`review-${name}-rail.png`),
    });
    await page.getByRole("button", { name: "Expand projects", exact: true })
      .click();
  }
  await page.locator(".otk-inactive-toggle").click();
  await expect(row(archived)).toHaveCount(0);
  await activity(state, "tstv1-worktree-2", "hold");
  await visibleOnScreen(row(archived));
  await expect(row(archived)).toHaveAttribute("data-inactive", "false");
  expect(
    (await state.product("inbox.get", {})).inbox.projects.find((p) =>
      p.directory === archived
    )?.inactive,
  ).toBe(false);
  await state.product("projects.inactive", { directory: two, inactive: true });
  await page.reload();
  await visibleOnScreen(
    row(archived).locator(".otk-status-light[data-state=working]"),
  );
  await expect(row(two)).toHaveCount(0);
  await state.product("layout.patch", {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await page.reload();
  await visibleOnScreen(
    row(one).locator(".otk-status-light[data-state=working]"),
  );
  await visibleOnScreen(
    row(archived).locator(".otk-status-light[data-state=working]"),
  );
  await activity(state, "tstv1-worktree-2", "freeze");
  await expect(row(archived)).toHaveAttribute("data-rollup", "blocked");
  await activity(state, "tstv1-worktree-2", "release");
  await expect(row(archived)).toHaveAttribute("data-rollup", "finished");
  await page.reload();
  await visibleOnScreen(
    row(archived).locator(".otk-status-light[data-state=finished]"),
  );
  // Finishes are acknowledged by viewing them in OTK, not by a status reset.
  await viewByUrl(state, page, "tstv1-worktree-2");
  await expect(row(archived)).toHaveAttribute("data-rollup", "none");
  await viewByUrl(state, page, "tstv1-worktree-0");
  await activity(state, "tstv1-worktree-0", "release");
  await expect(row(canonical)).toHaveAttribute("data-rollup", "none");
  await state.product("projects.inactive", {
    directory: canonical,
    inactive: true,
  });
  await state.product("layout.patch", { leftCollapsed: false });
  await expect(row(canonical)).toHaveCount(0);
  await page.locator(".otk-inactive-toggle").click();
  await visibleOnScreen(row(canonical));
  await expect(row(canonical)).toHaveAttribute("data-group", "inactive");
  // Explicitly activating child `one` lifts inactive `canonical` into Active for context.
  await state.product("projects.inactive", {
    directory: one,
    inactive: false,
  });
  await visibleOnScreen(row(canonical));
  await expect(row(canonical)).toHaveAttribute("data-group", "active");
  expect(
    (await state.product("inbox.get", {})).inbox.projects.find((p) =>
      p.directory === canonical
    )?.inactive,
  ).toBe(true);
  await row(canonical).locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark active", exact: true })
    .click();
  await expect.poll(async () =>
    (await state.product("inbox.get", {})).inbox.projects.find((p) =>
      p.directory === canonical
    )?.inactive
  ).toBe(false);
});
