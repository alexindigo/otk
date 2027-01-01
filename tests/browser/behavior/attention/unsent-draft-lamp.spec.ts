// SPDX-License-Identifier: LGPL-3.0-only
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  chips,
  prompt,
  readyChips,
  reply,
  upload,
} from "../../pages/composer.ts";
import { send } from "../../pages/primary-action.ts";
import { nativeIdle } from "../../pages/transcript.ts";
import type { Page } from "@playwright/test";

const viewport = (page: Page) =>
  page.locator('.otk-terminal .otk-tabs-panel[data-active="true"] canvas');
const terminals = (page: Page) =>
  page.getByRole("tablist", { name: "Terminals", exact: true }).getByRole(
    "tab",
  );

async function runTerminalCommand(page: Page, value: string) {
  await expect(viewport(page)).not.toHaveAttribute(
    "aria-label",
    "Terminal output",
  );
  await viewport(page).click({ position: { x: 8, y: 8 } });
  await page.keyboard.type(value);
  await page.keyboard.press("Enter");
}

async function clearComposer(page: Page) {
  await prompt(page).click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
}

test(
  "attention.unsent-draft-lamp-surfaces-whitespace-attachments-reload-and-send",
  {
    tag: ["@attention", "@sessions"],
  },
  async ({ state, page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 1000 });

    const otherDir = path.join(
      path.dirname(state.directory),
      "proj-draft-other",
    );
    await mkdir(otherDir, { recursive: true });
    await state.product("projects.add", { directory: otherDir });
    const { session: otherSession } = await state.product(
      "tasks.createSession",
      {
        directory: otherDir,
        name: "Other project task",
      },
    );

    const { session: s1, task } = await state.product("tasks.createSession", {
      directory: state.directory,
      name: "Draft attention task",
    });
    await state.product("session.rename", {
      sessionID: s1.id,
      title: "Draft primary session",
    });
    const { session: s2 } = await state.product("tasks.createSession", {
      taskID: task.id,
    });
    await state.product("session.rename", {
      sessionID: s2.id,
      title: "Draft secondary session",
    });
    // Establish initial V1 activity authority on s1 before testing UI composer Send.
    await state.queue(["Initial turn ready."]);
    await state.product("session.prompt", {
      sessionID: s1.id,
      mode: "normal",
      model: { provider: "fake", model: "scripted" },
      parts: [{ kind: "text", text: "Seed session" }],
    });
    await nativeIdle(state, s1.id);
    await state.product("sessions.acknowledge", {
      scope: "subtree",
      sessionID: s1.id,
    });

    const crumbLamp = (id: string) =>
      page.locator(`[data-crumb="${id}"] .otk-status-light`);
    const taskLamp = () =>
      page.locator(`[data-tab="${task.id}"] .otk-status-light`);
    const projectLamp = (dir: string) =>
      page.locator(
        `.otk-project-row[data-project=${
          JSON.stringify(dir)
        }] .otk-status-light`,
      );
    const sidebarTaskLamp = () =>
      page.locator(
        `[aria-label="Right panel"] [data-session-group="${task.id}"] .otk-status-light`,
      );
    const mapButton = () =>
      page.getByRole("button", { name: "Session map", exact: true });

    await openSession(state, page, s1.id);
    await expect(crumbLamp(s1.id)).toHaveAttribute("data-state", "none");
    await expect(taskLamp()).toHaveAttribute("data-state", "none");
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "data-state",
      "none",
    );

    // Whitespace-only input must keep all lamps neutral ("none").
    await prompt(page).click();
    await page.keyboard.type("   \t");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("  ");
    await expect(crumbLamp(s1.id)).toHaveAttribute("data-state", "none");
    await expect(taskLamp()).toHaveAttribute("data-state", "none");
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "data-state",
      "none",
    );

    // Non-whitespace text immediately turns crumb, task tab, project row, right-panel heading, and Session Map amber.
    await clearComposer(page);
    await page.keyboard.type("Unsent draft text");
    for (
      const lamp of [
        crumbLamp(s1.id),
        taskLamp(),
        projectLamp(state.directory),
        sidebarTaskLamp(),
      ]
    ) {
      await expect(lamp).toHaveAttribute("data-state", "dependencies");
      await expect(lamp).toHaveAttribute("aria-label", "Unsent draft");
      await expect(lamp).toHaveAttribute("title", "Unsent draft");
    }

    // Verify Session Map row also reflects amber Unsent draft.
    await mapButton().click();
    const mapSessionLamp = page.locator(
      `.otk-discovered-page [data-session="${s1.id}"] .otk-status-light`,
    );
    await expect(mapSessionLamp).toHaveAttribute("data-state", "dependencies");
    await expect(mapSessionLamp).toHaveAttribute("aria-label", "Unsent draft");

    // Return to s1 and clear the draft -> all lamps clear immediately.
    await page.locator(`.otk-discovered-page [data-session="${s1.id}"]`)
      .click();
    await expect(prompt(page)).toBeVisible();
    await clearComposer(page);
    for (
      const lamp of [
        crumbLamp(s1.id),
        taskLamp(),
        projectLamp(state.directory),
      ]
    ) {
      await expect(lamp).toHaveAttribute("data-state", "none");
    }

    // Attaching a file with empty text turns all surfaces amber; removing it clears them.
    await upload(page, [{
      name: "draft-note.txt",
      bytes: Buffer.from("attachment body").toString("base64"),
      mime: "text/plain",
    }]);
    await expect(readyChips(page)).toHaveCount(1);
    for (
      const lamp of [
        crumbLamp(s1.id),
        taskLamp(),
        projectLamp(state.directory),
      ]
    ) {
      await expect(lamp).toHaveAttribute("data-state", "dependencies");
      await expect(lamp).toHaveAttribute("aria-label", "Unsent draft");
    }
    await page.getByRole("button", { name: "Remove [File 1]", exact: true })
      .click();
    await expect(chips(page)).toHaveCount(0);
    for (
      const lamp of [
        crumbLamp(s1.id),
        taskLamp(),
        projectLamp(state.directory),
      ]
    ) {
      await expect(lamp).toHaveAttribute("data-state", "none");
    }

    // Multiple drafts in the same task/project report plural count "Unsent drafts (2)".
    await prompt(page).click();
    await page.keyboard.type("Draft in first session");
    await expect(taskLamp()).toHaveAttribute("aria-label", "Unsent draft");
    await openSession(state, page, s2.id);
    await prompt(page).click();
    await page.keyboard.type("Draft in second session");
    await expect(crumbLamp(s2.id)).toHaveAttribute(
      "aria-label",
      "Unsent draft",
    );
    await expect(taskLamp()).toHaveAttribute("aria-label", "Unsent drafts (2)");
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "aria-label",
      "Unsent drafts (2)",
    );

    // Clear s2 draft, keep s1 draft, switch to another project, and reload the browser.
    await clearComposer(page);
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "aria-label",
      "Unsent draft",
    );
    await openSession(state, page, otherSession.id);
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "data-state",
      "dependencies",
    );
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "aria-label",
      "Unsent draft",
    );

    await page.reload();
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "data-state",
      "dependencies",
    );
    await expect(projectLamp(state.directory)).toHaveAttribute(
      "aria-label",
      "Unsent draft",
    );

    // Return to s1, send the restored draft, and verify clean transition without stale amber lamp.
    await openSession(state, page, s1.id);
    await expect(prompt(page)).toContainText("Draft in first session");
    await expect(crumbLamp(s1.id)).toHaveAttribute(
      "aria-label",
      "Unsent draft",
    );
    await state.queue(["Draft reply completed."]);
    await expect(send(page)).toBeEnabled();
    await send(page).click();
    await reply(state, page, s1.id, "Draft reply completed.");
    await nativeIdle(state, s1.id);
    for (
      const lamp of [
        crumbLamp(s1.id),
        taskLamp(),
        projectLamp(state.directory),
      ]
    ) {
      await expect(lamp).toHaveAttribute("data-state", "none");
    }
  },
);

test(
  "attention.unsent-draft-combines-with-terminal-and-yields-to-higher-priority",
  {
    tag: ["@attention", "@sessions"],
  },
  async ({ state, page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 1000 });

    const { session: s1, task } = await state.product("tasks.createSession", {
      directory: state.directory,
      name: "Combined attention task",
    });
    await state.product("session.rename", {
      sessionID: s1.id,
      title: "Draft and terminal",
    });
    const { session: s2 } = await state.product("tasks.createSession", {
      taskID: task.id,
    });
    await state.product("session.rename", {
      sessionID: s2.id,
      title: "Higher priority sibling",
    });

    const taskLamp = () =>
      page.locator(`[data-tab="${task.id}"] .otk-status-light`);
    const projectLamp = () =>
      page.locator(
        `.otk-project-row[data-project=${
          JSON.stringify(state.directory)
        }] .otk-status-light`,
      );

    try {
      await openSession(state, page, s1.id);
      await page.getByRole("button", { name: "Open terminal", exact: true })
        .click();
      await expect(terminals(page)).toHaveCount(1);
      await runTerminalCommand(
        page,
        "printf 'draft-term-%s\\n' active; sleep 300",
      );
      await expect(viewport(page)).toHaveAttribute(
        "aria-label",
        /draft-term-active/,
      );
      await expect(taskLamp()).toHaveAttribute("data-state", "dependencies");
      await expect(taskLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1)",
      );
      await expect(projectLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1)",
      );

      // Typing a draft alongside a running terminal combines both descriptions honestly.
      await prompt(page).click();
      await page.keyboard.type("Draft with active terminal");
      await expect(taskLamp()).toHaveAttribute("data-state", "dependencies");
      await expect(taskLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1), Unsent draft",
      );
      await expect(projectLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1), Unsent draft",
      );

      // Clearing the draft leaves only the terminal count.
      await clearComposer(page);
      await expect(taskLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1)",
      );
      await expect(projectLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1)",
      );

      // Re-typing the draft and closing the terminal leaves only the unsent draft.
      await prompt(page).click();
      await page.keyboard.type("Draft survives terminal close");
      await expect(taskLamp()).toHaveAttribute(
        "aria-label",
        "Running in terminal (1), Unsent draft",
      );
      for (
        const terminal of await state.product("terminal.list", {
          sessionID: s1.id,
        })
      ) {
        await state.product("terminal.close", {
          sessionID: s1.id,
          terminalID: terminal.id,
        });
      }
      await expect(taskLamp()).toHaveAttribute("data-state", "dependencies");
      await expect(taskLamp()).toHaveAttribute("aria-label", "Unsent draft");
      await expect(projectLamp()).toHaveAttribute("aria-label", "Unsent draft");

      // Higher-priority finished state on unselected sibling s2 takes precedence over s1's unsent draft.
      await state.queue(["Sibling finished first."]);
      await state.product("session.prompt", {
        sessionID: s2.id,
        mode: "normal",
        model: { provider: "fake", model: "scripted" },
        parts: [{ kind: "text", text: "Trigger sibling finish" }],
      });
      await nativeIdle(state, s2.id);
      await expect(taskLamp()).toHaveAttribute("data-state", "finished");
      await expect(projectLamp()).toHaveAttribute("data-state", "finished");

      // Acknowledging s2's unseen finish reveals s1's amber Unsent draft lamp again.
      await state.product("sessions.acknowledge", {
        scope: "subtree",
        sessionID: s2.id,
      });
      await expect(taskLamp()).toHaveAttribute("data-state", "dependencies");
      await expect(taskLamp()).toHaveAttribute("aria-label", "Unsent draft");
      await expect(projectLamp()).toHaveAttribute("data-state", "dependencies");
      await expect(projectLamp()).toHaveAttribute("aria-label", "Unsent draft");

      // Clearing s1's draft returns everything to neutral.
      await clearComposer(page);
      await expect(taskLamp()).toHaveAttribute("data-state", "none");
      await expect(projectLamp()).toHaveAttribute("data-state", "none");
    } finally {
      for (
        const terminal of await state.product("terminal.list", {
          sessionID: s1.id,
        })
      ) {
        await state.product("terminal.close", {
          sessionID: s1.id,
          terminalID: terminal.id,
        });
      }
    }
  },
);
