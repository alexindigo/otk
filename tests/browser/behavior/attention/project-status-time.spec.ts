// SPDX-License-Identifier: LGPL-3.0-only
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { questions, seed, tool } from "../../pages/attention.ts";
import { setTextSize } from "../../pages/text-size.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test(
  "attention.sidebar-status-time-tracks-state-change-not-visit-and-survives-restart",
  {
    tag: ["@attention", "@projects", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    const welcomes: { build: string; instance: string }[] = [];
    page.on("websocket", (socket) => {
      if (!new URL(socket.url()).pathname.endsWith("/api/ws")) return;
      socket.on("framereceived", ({ payload }) => {
        const frame = parseWsTestFrame(payload);
        if (frame.t === "welcome") welcomes.push(frame.sidecar);
      });
    });
    const root = path.dirname(state.directory);
    const finSeed = await state.controller.call<{
      id: string;
      nativeID: string;
      directory: string;
    }>("nativeRequest", {
      lease: state.lease.lease,
      path: "/session",
      method: "POST",
      project: "secondary",
      body: { title: "Finished session" },
    });
    const dirs = {
      blocked: state.directory,
      finished: finSeed.directory,
      working: path.join(root, "proj-working"),
      quiet: path.join(root, "proj-quiet"),
    };
    for (const dir of [dirs.working, dirs.quiet]) {
      await mkdir(dir, { recursive: true });
      await state.product("projects.add", { directory: dir });
    }
    await state.product("projects.add", { directory: dirs.finished });
    const blockSession = await seed(state, "Blocked session");
    const { session: quietSession } = await state.product(
      "tasks.createSession",
      {
        directory: dirs.quiet,
        name: "Quiet task",
      },
    );
    await state.product("session.rename", {
      sessionID: quietSession.id,
      title: "Quiet workspace",
    });
    const { session: workSession } = await state.product(
      "tasks.createSession",
      {
        directory: dirs.working,
        name: "Working task",
      },
    );
    await state.product("session.rename", {
      sessionID: workSession.id,
      title: "Working session",
    });
    const finSession = { id: finSeed.id };
    const sendPrompt = (sessionID: string, text: string) =>
      state.product("session.prompt", {
        sessionID,
        mode: "normal",
        model: { provider: "fake", model: "scripted" },
        parts: [{ kind: "text", text }],
      });
    const shotPath = (name: string) =>
      process.env.OTK_B_SHOT_DIR
        ? path.join(process.env.OTK_B_SHOT_DIR, name)
        : info.outputPath(name);

    await state.product("prefs.set", { key: "theme", value: "otk-dark" });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await state.product("prefs.set", { key: "notify.toast", value: false });
    await state.product("layout.patch", { leftWidth: 320 });

    await page.clock.install();
    await openSession(state, page, quietSession.id);

    const row = (directory: string) =>
      page.locator(
        `.otk-project-row[data-project=${JSON.stringify(directory)}]`,
      );
    const timer = (directory: string) =>
      row(directory).locator(".otk-project-visit time");

    // 1. Quiet project: stateSince comes from session activity, not visit.
    await expect(row(dirs.quiet)).toHaveAttribute("data-rollup", "none");
    await expect(timer(dirs.quiet)).toBeVisible();
    await expect(timer(dirs.quiet)).toHaveAccessibleName(
      /^No activity(?:, just now| for .+)$/,
    );
    await expect(timer(dirs.quiet).locator("..")).toHaveAttribute(
      "title",
      /^No activity(?:, just now| for .+)$/,
    );
    const quietSinceBeforeVisit = await timer(dirs.quiet).getAttribute(
      "datetime",
    );
    expect(quietSinceBeforeVisit).toBeTruthy();

    // Visiting/opening the project alone must NOT reset stateSince!
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await state.product("projects.visit", {
      directory: dirs.quiet,
      active: true,
    });
    await expect(timer(dirs.quiet)).toHaveAttribute(
      "datetime",
      quietSinceBeforeVisit!,
    );

    // 2. Finished project: run finishes unseen -> timer shows "Finished ...".
    await state.queue(["Done with finished task."]);
    await sendPrompt(finSession.id, "Complete the finished task");
    await expect(row(dirs.finished)).toHaveAttribute("data-rollup", "finished");
    await expect(timer(dirs.finished)).toBeVisible();
    await expect(timer(dirs.finished)).toHaveAccessibleName(
      /^Finished(?: just now| .+ ago)$/,
    );
    await expect(timer(dirs.finished).locator("..")).toHaveAttribute(
      "title",
      /^Finished(?: just now| .+ ago)$/,
    );
    const finSinceBeforeOpen = await timer(dirs.finished).getAttribute(
      "datetime",
    );
    expect(finSinceBeforeOpen).toBeTruthy();

    // Opening/visiting the finished project (without acknowledging) must NOT change its time.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await state.product("projects.visit", {
      directory: dirs.finished,
      active: true,
    });
    await expect(timer(dirs.finished)).toHaveAttribute(
      "datetime",
      finSinceBeforeOpen!,
    );

    // 3. Blocked project: session asks a question -> timer shows "Waiting for you ...".
    await tool(state, "question", { questions: [questions[0]!] });
    await sendPrompt(blockSession.id, "Ask a question and wait");
    await expect(row(dirs.blocked)).toHaveAttribute("data-rollup", "blocked");
    await expect(timer(dirs.blocked)).toBeVisible();
    await expect(timer(dirs.blocked)).toHaveAccessibleName(
      /^Waiting for you(?:, just started| for .+)$/,
    );
    await expect(timer(dirs.blocked).locator("..")).toHaveAttribute(
      "title",
      /^Waiting for you(?:, just started| for .+)$/,
    );
    const blockedSinceBeforeRestart = await timer(dirs.blocked).getAttribute(
      "datetime",
    );
    expect(blockedSinceBeforeRestart).toBeTruthy();

    // 4. Working project: held run -> timer shows "Working ...".
    const { gate } = await state.queue(["Work finished."], "held");
    try {
      await sendPrompt(workSession.id, "Stay working");
      await expect(row(dirs.working)).toHaveAttribute("data-rollup", "working");
      await expect(timer(dirs.working)).toHaveAttribute("data-tone", "muted");
      await expect(timer(dirs.working)).toHaveAccessibleName(
        /^Working(?:, just started| for .+)$/,
      );
      await expect(timer(dirs.working).locator("..")).toHaveAttribute(
        "title",
        /^Working(?:, just started| for .+)$/,
      );
      const workSinceBeforeRestart = await timer(dirs.working).getAttribute(
        "datetime",
      );
      expect(workSinceBeforeRestart).toBeTruthy();

      // Advance browser clock by 1h 12m so all four rows show non-trivial elapsed
      // times (1h 12m for active/attention states, 1h for quiet) before & after restart.
      await page.clock.fastForward(4_320_000);
      await expect(timer(dirs.working)).toHaveText("1h 12m");
      await expect(timer(dirs.blocked)).toHaveText("1h 12m");
      await expect(timer(dirs.finished)).toHaveText("1h 12m");
      await expect(timer(dirs.quiet)).toHaveText("1h");

      // Check viewports 1440x1000 and 2000x1196 at 100% and 150% text size.
      for (
        const [vp, textSize] of [
          [{ width: 1440, height: 1000 }, "100"],
          [{ width: 1440, height: 1000 }, "150"],
          [{ width: 2000, height: 1196 }, "100"],
          [{ width: 2000, height: 1196 }, "150"],
        ] as const
      ) {
        await page.setViewportSize(vp);
        await setTextSize(state, page, textSize);
        for (const dir of Object.values(dirs)) {
          await expect(timer(dir)).toBeVisible();
        }
        if (vp.width === 1440 && textSize === "100") {
          await page.screenshot({
            path: shotPath("sidebar-status-before-restart.png"),
            animations: "disabled",
            fullPage: true,
          });
        }
      }
      await page.setViewportSize({ width: 1440, height: 1000 });
      await setTextSize(state, page, "100");

      // 5. Restart OTK sidecar, wait for the browser to reconnect to the new
      // sidecar instance, and verify ALL 4 projects keep their exact stateSince!
      expect(welcomes.length).toBeGreaterThan(0);
      const beforeInstance = welcomes.at(-1)!.instance;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      await expect.poll(() => welcomes.at(-1)?.instance).not.toBe(
        beforeInstance,
      );

      await expect(row(dirs.working)).toHaveAttribute("data-rollup", "working");
      await expect(row(dirs.blocked)).toHaveAttribute("data-rollup", "blocked");
      await expect(row(dirs.finished)).toHaveAttribute(
        "data-rollup",
        "finished",
      );
      await expect(row(dirs.quiet)).toHaveAttribute("data-rollup", "none");

      await expect(timer(dirs.working)).toHaveAttribute(
        "datetime",
        workSinceBeforeRestart!,
      );
      await expect(timer(dirs.blocked)).toHaveAttribute(
        "datetime",
        blockedSinceBeforeRestart!,
      );
      await expect(timer(dirs.finished)).toHaveAttribute(
        "datetime",
        finSinceBeforeOpen!,
      );
      await expect(timer(dirs.quiet)).toHaveAttribute(
        "datetime",
        quietSinceBeforeVisit!,
      );
      await expect(timer(dirs.working)).toHaveText("1h 12m");
      await expect(timer(dirs.blocked)).toHaveText("1h 12m");
      await expect(timer(dirs.finished)).toHaveText("1h 12m");
      await expect(timer(dirs.quiet)).toHaveText("1h");

      await page.screenshot({
        path: shotPath("sidebar-status-after-restart.png"),
        animations: "disabled",
        fullPage: true,
      });

      // 6. Opening the finished project alone keeps its finished state and time;
      // acknowledging the finished session moves finished -> none at a new time.
      await row(dirs.finished).locator(".otk-project-open").click();
      await page.mouse.move(700, 500);
      await expect(row(dirs.finished)).toHaveAttribute("aria-current", "page");
      await expect(row(dirs.finished)).toHaveAttribute(
        "data-rollup",
        "finished",
      );
      await expect(timer(dirs.finished)).toHaveAttribute(
        "datetime",
        finSinceBeforeOpen!,
      );
      await state.product("sessions.acknowledge", {
        scope: "subtree",
        sessionID: finSession.id,
      });
      await expect(row(dirs.finished)).toHaveAttribute("data-rollup", "none");
      await expect(timer(dirs.finished)).toHaveAccessibleName(
        /^No activity(?:, just now| for .+)$/,
      );
      const finSinceAfterSeen = await timer(dirs.finished).getAttribute(
        "datetime",
      );
      expect(finSinceAfterSeen).toBeTruthy();
      expect(Date.parse(finSinceAfterSeen!)).toBeGreaterThan(
        Date.parse(finSinceBeforeOpen!),
      );
    } finally {
      await state.release(gate);
    }
  },
);
