// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  prompt,
  settledNativeReply,
  toolScript,
} from "../../pages/transcript.ts";

test.use({ profile: "messages-forms", viewport: { width: 1280, height: 800 } });

const tags = { tag: ["@sessions", "@menus", "@contracts", "@isolated"] };
const publication = { timeout: 3_000 };
const transports = ["held", "offline"] as const;
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const panel = (page: Page, name: string) =>
  page.getByRole("tabpanel", { name, exact: true });

async function start(
  state: TestState,
  page: Page,
  layout: Parameters<typeof openSession>[3],
) {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Layout availability",
  });
  const frames = await wire(page);
  await openSession(state, page, id, layout);
  return { id, frames };
}

async function clickWithoutLayoutReply(
  page: Page,
  frames: Awaited<ReturnType<typeof wire>>,
  transport: (typeof transports)[number],
  trigger: Locator,
  expectDestination: () => Promise<void>,
) {
  // The expanded Projects column exposes a nested light; its rail can expose
  // the same state directly on the connection action instead.
  const connection = page.locator(
    '.otk-server-connections [data-connection="local"] [data-connection-state], ' +
      '.otk-server-connections [data-connection="local"][data-connection-state]',
  );
  await expect(connection, "connected before injecting the transport fault")
    .toHaveAttribute("data-connection-state", "connected");
  await expect(trigger, "source control before injecting the transport fault")
    .toBeVisible();

  try {
    if (transport === "offline") {
      await page.context().setOffline(true);
      frames.close();
      await expect(connection, "local socket is disconnected before the click")
        .toHaveAttribute("data-connection-state", /^(?!connected$).+$/);
    } else {
      frames.hold((frame, request) =>
        frame.t === "prefs" ||
        (frame.t === "request.result" && request?.method === "layout.patch")
      );
    }

    await trigger.click();
    await expectDestination();
    // Don't gate the destination check on a round trip. On green, confirm both
    // server acknowledgement paths really were intercepted before releasing.
    if (transport === "held") {
      await expect.poll(() => ({
        result: frames.held.some(({ frame, request }) =>
          frame.t === "request.result" && request?.method === "layout.patch"
        ),
        prefs: frames.held.some(({ frame }) => frame.t === "prefs"),
      }), { message: "hold the layout result and prefs broadcast" })
        .toEqual({ result: true, prefs: true });
    }
  } finally {
    if (transport === "offline") await page.context().setOffline(false);
    else frames.release();
  }
}

for (const transport of transports) {
  for (
    const [side, collapse, expand] of [
      ["left", "Collapse projects", "Expand projects"],
      ["right", "Collapse right panel", "Open right panel"],
    ] as const
  ) {
    for (const motion of ["collapse", "expand"] as const) {
      test(`sessions.layout-${side}-${motion}-${transport}`, tags, async ({
        isolatedState: state,
        page,
      }) => {
        const startsCollapsed = motion === "expand";
        const { frames } = await start(state, page, {
          leftCollapsed: side === "left" && startsCollapsed,
          rightCollapsed: side === "right" && startsCollapsed,
        });
        const rail = page.locator(`aside[data-side="${side}"]`);
        const trigger = button(page, startsCollapsed ? expand : collapse);
        await expect(rail).toHaveAttribute(
          "data-collapsed",
          String(startsCollapsed),
        );
        await expect(trigger).toHaveAttribute(
          "aria-expanded",
          String(!startsCollapsed),
        );

        await clickWithoutLayoutReply(
          page,
          frames,
          transport,
          trigger,
          async () => {
            await expect(
              rail,
              `${side} rail must ${motion} without a server reply`,
            )
              .toHaveAttribute(
                "data-collapsed",
                String(!startsCollapsed),
                publication,
              );
            await expect(button(page, startsCollapsed ? collapse : expand))
              .toHaveAttribute(
                "aria-expanded",
                String(startsCollapsed),
                publication,
              );
          },
        );
      });
    }
  }

  for (const from of ["panel", "rail"] as const) {
    test(
      `sessions.layout-select-images-from-${from}-${transport}`,
      tags,
      async ({ isolatedState: state, page }) => {
        const rightCollapsed = from === "rail";
        const { frames } = await start(state, page, {
          leftCollapsed: false,
          rightCollapsed,
        });
        const views = page.getByRole("tablist", { name: "Right panel views" });
        const images = views.getByRole("tab", { name: "Images", exact: true });
        await expect(views).toHaveAttribute(
          "aria-orientation",
          rightCollapsed ? "vertical" : "horizontal",
        );
        await expect(views.getByRole("tab", { name: "Sessions", exact: true }))
          .toHaveAttribute("aria-selected", "true");
        if (rightCollapsed) await expect(panel(page, "Sessions")).toBeHidden();
        else await expect(panel(page, "Sessions")).toBeVisible();

        await clickWithoutLayoutReply(
          page,
          frames,
          transport,
          images,
          async () => {
            await expect(
              panel(page, "Images"),
              "Images must own the open panel",
            )
              .toBeVisible(publication);
            await expect(images).toHaveAttribute(
              "aria-selected",
              "true",
              publication,
            );
          },
        );
      },
    );
  }

  test(`sessions.layout-work-jump-${transport}`, tags, async ({
    isolatedState: state,
    page,
  }) => {
    const { id, frames } = await start(state, page, {
      leftCollapsed: false,
      rightCollapsed: true,
    });
    const action = "Verify working directory";
    const answer = `Finished: ${action}.`;
    await toolScript(
      state,
      "bash",
      { command: "pwd", description: action },
      answer,
    );
    await prompt(page, "Check the current working directory.");
    await settledNativeReply(state, id, answer);
    await expect(page.locator(".otk-message-flow")).toContainText(answer);

    const strip = page.locator(".otk-work-strip").last();
    const run = strip.locator("[data-run]").last();
    const work = panel(page, "Work log");
    await expect(button(page, "Open right panel")).toBeVisible();
    await expect(work).toBeHidden();
    await expect(strip).toBeEnabled();

    await clickWithoutLayoutReply(page, frames, transport, run, async () => {
      await expect(work, "the transcript jump must open Work log").toBeVisible(
        publication,
      );
      await expect(work.locator("[data-work-run]").filter({ hasText: action }))
        .toHaveClass(/\bis-selected\b/, publication);
      await expect(strip).toHaveAttribute("aria-current", "true", publication);
    });
  });
}
