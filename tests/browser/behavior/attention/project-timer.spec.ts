// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { writeFile } from "node:fs/promises";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test("attention.sidebar-timers-use-run-and-visit-clocks", {
  tag: ["@attention", "@projects", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const selected = await seed(state, "Review console");
  const running = await seed(state, "Background work");
  const finished = await state.controller.call<{
    id: string;
    nativeID: string;
    directory: string;
  }>("nativeRequest", {
    lease: state.lease.lease,
    path: "/session",
    method: "POST",
    project: "secondary",
    body: { title: "Finished review" },
  });
  for (const directory of [state.directory, finished.directory]) {
    await state.product("projects.visit", { directory, active: true });
  }
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Background work",
    sessions: [running.id],
  });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await state.product("prefs.set", { key: "notify.toast", value: false });
  await page.clock.install();
  await openSession(state, page, selected.id);
  const row = (directory: string) =>
    page.locator(
      `.otk-project-row[data-project=${JSON.stringify(directory)}]`,
    );
  const green = row(state.directory), yellow = row(finished.directory);
  const timer = (project: typeof green) =>
    project.locator(".otk-project-visit time");
  await expect(green).toHaveAttribute("data-rollup", "none");
  await expect(timer(green)).toHaveText("now");

  await state.queue(["Review finished."]);
  const prompt = (text: string) => ({
    parts: [{ type: "text", text }],
  });
  await state.controller.call("nativeRequest", {
    lease: state.lease.lease,
    path: `/session/${finished.nativeID}/prompt_async`,
    method: "POST",
    project: "secondary",
    body: prompt("Finish an unseen review"),
  });
  await expect(yellow).toHaveAttribute("data-rollup", "finished");
  await expect(timer(yellow)).toHaveText("now");
  const yellowVisit = await timer(yellow).getAttribute("datetime");
  const { gate } = await state.queue(["Work finished."], "held");
  try {
    await state.native(
      `/session/${running.id}/prompt_async`,
      "POST",
      prompt("Work in the background"),
    );
    await expect(green).toHaveAttribute("data-rollup", "working");
    // Native busy can arrive before the held request reaches the provider.
    await expect.poll(async () =>
      (await state.observe<{ pending: number }>()).pending
    ).toBe(0);
    const box = await green.boundingBox();
    const run = timer(green);
    await expect(run).toHaveAttribute("data-tone", "muted");
    const taskRun = page.locator(`[data-session-group="${task.id}"] time`);
    await expect(taskRun).toHaveAttribute("data-tone", "muted");
    // 2.273 / B3: only the duration is visible; assistive technology names the state.
    await expect(run).toHaveText("now");
    await expect(run).toHaveAccessibleName("Working, just started");
    await expect(taskRun).toHaveAccessibleName("Running, just started");
    await page.clock.fastForward(60_000);
    await expect(run).toHaveText("1m");
    await expect(run).toHaveAccessibleName("Working for 1 minute");
    await expect(taskRun).toHaveText("1m");
    await expect(taskRun).toHaveAccessibleName("Running for 1 minute");
    await page.clock.fastForward(3_540_000);
    await expect(run).toHaveText("1h");
    await expect(run).toHaveAccessibleName("Working for 1 hour");
    await expect(taskRun).toHaveText("1h");
    await expect(taskRun).toHaveAccessibleName("Running for 1 hour");
    await expect(timer(yellow)).toHaveText("1h");
    await expect(timer(yellow)).toHaveAttribute("datetime", yellowVisit!);
    expect(await green.boundingBox()).toEqual(box);
    for (
      const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      for (const shown of [run, taskRun, timer(yellow)]) {
        await expect(shown).toBeVisible();
      }
      expect(
        await run.evaluate((element) => {
          const muted = getComputedStyle(element.parentElement!).color;
          const parts = Array.from(
            element.querySelectorAll(".otk-time-unit, .otk-time-value"),
          );
          return parts.length >= 2 &&
            parts.every((part) => getComputedStyle(part).color === muted);
        }),
      ).toBe(true);
      const attention = timer(yellow);
      expect(
        await attention.evaluate((element) =>
          getComputedStyle(element.querySelector(".otk-time-unit")!).color !==
            getComputedStyle(element.querySelector(".otk-time-value")!).color
        ),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`project-timer-pair-${name}.png`),
        animations: "disabled",
        fullPage: true,
      });
    }
  } finally {
    await state.release(gate);
  }
  await expect(green).toHaveAttribute("data-rollup", "finished");
});

test.describe("native sidebar shell clock", () => {
  // The isolated inventory profile permits a read of the native shell roster.
  test.use({ profile: "attention-orphaned-jobs" });

  test("attention.sidebar-times-a-running-shell-without-a-model-run", {
    tag: ["@attention", "@projects", "@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const owner = await seed(state, "Shell owner");
    const v2 = owner.id.startsWith("opcv2-");
    const release = "release-sidebar-shell";
    // V1 wraps the submitted command in eval. Keep the loop in a fixture file
    // so that V1 cannot expand the command substitution before Bash parses it.
    await writeFile(
      `${state.directory}/hold-sidebar-shell.sh`,
      `for i in $(seq 1 300); do test -f ${release} && exit 0; sleep 0.1; done; exit 1\n`,
    );
    const row = page.locator(
      `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
    );
    const clock = row.locator('.otk-project-visit time[data-tone="muted"]');
    await openSession(state, page, owner.id);
    await expect(row).toHaveAttribute("data-rollup", "none");
    const input = promptBox(page);
    await input.press("!");
    await input.fill("bash ./hold-sidebar-shell.sh");
    const native = () =>
      state.native<Record<string, { type?: string }>>("/session/status");
    try {
      await input.press("Enter");
      if (v2) {
        const runningShell = async () => {
          const { data } = await state.native<{
            data: {
              metadata: { sessionID?: string };
              time: { started: number };
              status: string;
            }[];
          }>("/shell");
          return data.find(({ metadata, status }) =>
            metadata.sessionID === owner.nativeID && status === "running"
          );
        };
        await expect.poll(runningShell).toBeTruthy();
        expect((await native())[owner.nativeID]).toBeUndefined();
        const shell = (await runningShell())!;
        await expect(row).toHaveAttribute("data-rollup", "working");
        await expect(clock).toHaveAttribute(
          "datetime",
          new Date(shell.time.started).toISOString(),
        );
      } else {
        await expect.poll(async () => (await native())[owner.nativeID]?.type)
          .toBe("busy");
        await expect(row).toHaveAttribute("data-rollup", "working");
        await expect(clock).toBeVisible();
      }
      // 2.273 / B3: a shell-only run uses the same visible and accessible labels.
      await expect(clock).toHaveText(/^(?:now|\d+[dhm](?: \d+[hm])?)$/);
      await expect(clock).toHaveAccessibleName(
        /^Working(?:, just started| for .+)$/,
      );
      await expect(clock.locator("..")).toHaveAttribute(
        "title",
        /^Working(?:, just started| for .+)$/,
      );
    } finally {
      await writeFile(`${state.directory}/${release}`, "done\n");
    }
    await expect(row).not.toHaveAttribute("data-rollup", "working");
    await expect(clock).toHaveCount(0);
  });
});
