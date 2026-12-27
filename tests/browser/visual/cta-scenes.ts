// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import {
  contextCommand,
  contextMenu,
  paletteCommand,
  rightClick,
} from "../pages/menus.ts";
import { newSessionInTask, taskCrumb } from "../pages/crumbs.ts";
import { promptBox } from "../support/prompt.ts";
import { wire } from "../fixtures/wire.ts";
import { seed } from "../pages/attention.ts";

const poses = {
  "cta-add-project": "Add project",
  "cta-save-task": "Save task",
  "cta-add-server": "Add server",
  "cta-save-project": "Save changes",
  "cta-save-theme": "Save theme",
  "cta-confirm-close": "Continue",
  "cta-setup": "Set up OTK",
  "cta-login": "Log in",
  "cta-delete-program": "Delete program",
  "cta-retry-execution": "Retry",
  "cta-terminal-run": "Run",
  "cta-connect-provider": "Connect",
  "cta-start-sign-in": "Start sign-in",
  "cta-complete-sign-in": "Complete sign-in",
  "cta-rename-account": "Save name",
  "cta-activate-account": "Make active",
  "cta-remove-account": "Remove account",
} as const;

type CtaScene = keyof typeof poses;

export function canonicalCta(scene: string): scene is CtaScene {
  return Object.hasOwn(poses, scene);
}

export function ctaControl(page: Page, scene: CtaScene) {
  const scope = scene === "cta-retry-execution"
    ? page.getByRole("region", { name: "New session", exact: true })
    : scene === "cta-add-project"
    ? page.getByRole("dialog", { name: "Add project", exact: true })
    : page;
  return scope.getByRole("button", { name: poses[scene], exact: true });
}

async function openCommand(page: Page, command: string) {
  await page.keyboard.press("Control+k");
  await page.locator("input[name=command-search]").fill(command);
  await paletteCommand(page, command).click();
}

async function providerPose(page: Page, scene: CtaScene) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const providers = page.getByRole("region", {
    name: "Providers",
    exact: true,
  });
  const accountOnly = scene === "cta-activate-account";
  await providers.getByRole("button", {
    name: accountOnly
      ? "Account actions for Backup account"
      : "Provider actions for Visual provider",
    exact: true,
  }).click();
  const entry = scene === "cta-rename-account"
    ? "Rename"
    : scene === "cta-activate-account"
    ? "Make active"
    : scene === "cta-remove-account"
    ? "Remove"
    : "Connect another account";
  await page.getByRole("menuitem", { name: entry, exact: true }).click();
  if (scene === "cta-start-sign-in" || scene === "cta-complete-sign-in") {
    const dialog = page.getByRole("dialog", {
      name: "Connect Visual provider",
    });
    if (scene === "cta-complete-sign-in") {
      await dialog.getByRole("button", { name: "Start sign-in", exact: true })
        .click();
    }
  }
}

async function prepareFailedExecution(page: Page, state: TestState) {
  await state.product("execution.set", {
    scope: { kind: "other", id: "other" },
    mode: "container",
    template: "debian",
  });
  const stream = await wire(page);
  return async () => {
    stream.hold((frame) => frame.t === "programs");
    await state.product("execution.set", {
      scope: { kind: "other", id: "other" },
      mode: "host",
    });
    await newSessionInTask(page).click();
    await promptBox(page).fill("Start container for retry scene");
    await promptBox(page).press("Enter");
    await expect(ctaControl(page, "cta-retry-execution")).toBeEnabled();
    await promptBox(page).blur();
  };
}

/** Drive actual product entries, including the isolated authentication sidecar. */
export async function openCtaScene(
  page: Page,
  state: TestState,
  scene: CtaScene,
  openParent: (markOpen?: boolean) => Promise<void>,
) {
  if (scene === "cta-save-project") {
    const session = await seed(state, "Project settings fixture");
    const directory = state.directory;
    const { projectID } = await state.product("project.settings", {
      directory,
    });
    // The canonical frame must not paint the fixture's allocated checkout name.
    await state.product("project.update", {
      directory,
      projectID,
      patch: { name: "Review project" },
    });
    await page.goto(`${state.url}/#/local/${session.id}`);
    await page.locator(".otk-project-chip-trigger").click();
    await page.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    await page.getByRole("dialog").getByRole("textbox", {
      name: "Project name",
    })
      .fill("Release tooling");
    await expect(ctaControl(page, scene)).toBeEnabled();
  } else if (scene === "cta-setup" || scene === "cta-login") {
    const { url } = await state.controller.call<{ url: string }>("auxiliary", {
      lease: state.lease.lease,
      kind: scene === "cta-setup" ? "setup" : "password",
    });
    await page.goto(url);
  } else {
    const failExecution = scene === "cta-retry-execution"
      ? await prepareFailedExecution(page, state)
      : undefined;
    if (scene === "cta-terminal-run") {
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "release",
        target: "visual-terminal-paste",
      });
    }
    if (scene === "cta-start-sign-in" || scene === "cta-complete-sign-in") {
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "select-visual-provider-oauth",
      });
    }
    await openParent(scene === "cta-confirm-close");
    switch (scene) {
      case "cta-delete-program": {
        await page.locator(".otk-inbox-scroll").click({
          button: "right",
          position: { x: 45, y: 420 },
        });
        await page.getByRole("menuitem", { name: "New program" }).click();
        const field = page.getByRole("textbox", { name: "New program" });
        await field.fill("Review program");
        await field.press("Enter");
        await page.getByRole("button", {
          name: "Program menu for Review program",
        }).click();
        await page.getByRole("menuitem", { name: "Delete program..." }).click();
        break;
      }
      case "cta-retry-execution":
        await failExecution!();
        break;
      case "cta-terminal-run":
        await page.getByText("printf review", { exact: true }).click({
          button: "right",
        });
        await page.getByRole("menuitem", {
          name: "Send to terminal: printf review",
        }).click();
        await expect(page.getByRole("group", { name: "Pasted command" }))
          .toContainText("printf review");
        break;
      case "cta-connect-provider":
      case "cta-start-sign-in":
      case "cta-complete-sign-in":
      case "cta-rename-account":
      case "cta-activate-account":
      case "cta-remove-account":
        await providerPose(page, scene);
        break;
      case "cta-add-project": {
        await openCommand(page, "project.add");
        const dialog = page.getByRole("dialog", {
          name: "Add project",
          exact: true,
        });
        await expect(dialog.getByRole("textbox", { name: "Project name" }))
          .toBeVisible();
        await expect(dialog.getByRole("button", { name: "Advanced" }))
          .toHaveAttribute("aria-expanded", "false");
        break;
      }
      case "cta-save-task":
        await openCommand(page, "task.rename");
        break;
      case "cta-add-server":
        await page.getByRole("button", { name: "Settings", exact: true })
          .click();
        break;
      case "cta-save-theme":
        await page.keyboard.press("Control+k");
        await page.locator("input[name=command-search]").fill("Choose theme");
        await page.locator('[data-command="theme.open"]').click();
        break;
      case "cta-confirm-close": {
        await state.controller.call("scenario", {
          lease: state.lease.lease,
          action: "hold",
        });
        const crumb = taskCrumb(page, "tstv1-otk");
        await rightClick(page, crumb);
        await contextCommand(contextMenu(page), "session.close").click();
        break;
      }
    }
  }
  const cta = ctaControl(page, scene);
  await cta.scrollIntoViewIfNeeded();
  await expect(cta).toBeInViewport();
}
