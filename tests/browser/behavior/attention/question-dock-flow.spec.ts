// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { questions, seed, tool } from "../../pages/attention.ts";
import type { Page } from "@playwright/test";

test.use({ profile: "contract-attention-native" });

const latest = "Last line before the agent asks";
const transcript = (page: Page) =>
  page.getByRole("region", { name: "Transcript", exact: true });

async function geometry(page: Page) {
  return await page.locator(".otk-session-view").evaluate((view, latest) => {
    const viewport = view.querySelector(".otk-messages")!;
    const port = viewport.getBoundingClientRect();
    const dock = view.querySelector(".otk-composer-dock")!
      .getBoundingClientRect();
    const takeover = view.querySelector(".otk-takeover")!
      .getBoundingClientRect();
    const boundary = Math.min(port.bottom, dock.top, takeover.top);
    const last = Array.from(viewport.querySelectorAll(".otk-user-bubble")).find(
      (
        node,
      ) => node.textContent?.includes(latest),
    )?.getBoundingClientRect();
    return {
      overflow: viewport.scrollHeight - viewport.clientHeight,
      distance: viewport.scrollHeight - viewport.clientHeight -
        viewport.scrollTop,
      overlap: Math.max(0, port.bottom - boundary),
      hidden: last
        ? Math.max(0, last.bottom - boundary, port.top - last.top)
        : Infinity,
      height: takeover.height,
      dockHeight: dock.height,
      viewHeight: view.getBoundingClientRect().height,
    };
  }, latest);
}

async function expectVisibleTail(page: Page) {
  await expect.poll(async () => (await geometry(page)).distance)
    .toBeLessThanOrEqual(1);
  const probe = await geometry(page);
  expect(probe.overflow).toBeGreaterThan(0);
  expect.soft(probe.overlap, "transcript/dock overlap").toBeLessThanOrEqual(.5);
  expect.soft(probe.hidden, "last line hidden by the dock").toBeLessThanOrEqual(
    .5,
  );
  expect.soft(probe.height, "takeover cap").toBeLessThanOrEqual(
    probe.viewHeight / 2 + 1,
  );
  expect.soft(probe.dockHeight, "composer dock including its chrome")
    .toBeLessThanOrEqual(probe.viewHeight / 2 + 1);
}

for (const width of [1280, 420]) {
  for (const kind of ["question", "long-question", "permission"] as const) {
    test(`attention.takeover-flow-${kind}-${width}`, {
      tag: ["@attention", "@isolated"],
    }, async ({ isolatedState: state, page }) => {
      await page.setViewportSize({ width, height: 800 });
      const session = await seed(state, "In-flow takeover");
      await openSession(state, page, session.id);
      await state.product("layout.patch", {
        leftCollapsed: width !== 420,
        leftWidth: 200,
        rightCollapsed: true,
      });
      const earlier = "The earlier response ends here.";
      await state.queue([
        "An earlier paragraph of the conversation, before the agent had a question.\n\n"
          .repeat(30) + earlier,
      ]);
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Begin a long conversation" }],
      });
      await expect(transcript(page).getByText(earlier, { exact: true }))
        .toBeVisible();
      await expect.poll(async () =>
        (await state.native<Record<string, { type: string }>>(
          "/session/status",
        ))[
          session.nativeID
        ]?.type ?? "idle"
      ).toBe("idle");
      await expect.poll(() =>
        transcript(page).evaluate((el) => el.scrollHeight - el.clientHeight)
      ).toBeGreaterThan(0);
      await expect.poll(() =>
        transcript(page).evaluate((el) =>
          el.scrollHeight - el.clientHeight - el.scrollTop
        )
      ).toBeLessThanOrEqual(1);
      if (kind === "permission") {
        await tool(state, "read", { filePath: `${state.directory}/README.md` });
      } else {
        const q = questions[0];
        await tool(state, "question", {
          questions: [
            kind === "question" ? q : {
              ...q,
              options: Array.from({ length: 14 }, (_, index) => ({
                label: `Option ${index + 1}`,
                description: "A choice with a little context.",
              })),
            },
          ],
        });
      }
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: latest }],
      });
      const dock = page.locator(
        kind === "permission" ? ".otk-permission-dock" : ".otk-question-dock",
      );
      await expect(dock).toBeVisible();
      await expectVisibleTail(page);

      if (kind !== "permission" && width === 420) {
        await expect(dock.locator(".otk-takeover-where")).toBeHidden();
        const row = await dock.locator(".otk-takeover-header").evaluate(
          (header) => {
            const bounds = header.getBoundingClientRect();
            const title = header.querySelector("h2")!.getBoundingClientRect();
            const toggle = header.querySelector(".otk-takeover-collapse")!
              .getBoundingClientRect();
            const lamp = header.querySelector(".otk-status-light")!
              .getBoundingClientRect();
            return {
              right: Math.abs(bounds.right - toggle.right),
              centers: Math.max(...[title, lamp].map((box) =>
                Math.abs(
                  box.top + box.height / 2 - toggle.top - toggle.height / 2,
                )
              )),
            };
          },
        );
        expect(row.right).toBeLessThanOrEqual(1);
        expect(row.centers).toBeLessThanOrEqual(1);
      }

      if (kind === "question") {
        const port = transcript(page);
        // Start End while the dock is compact, then expand it on the first
        // scroll frame. The real control changes the transcript's allocation
        // while the browser is still moving to its original end target.
        await dock.getByRole("button", { name: "Hide the question" }).press(
          "Enter",
        );
        await port.evaluate((element) => {
          element.addEventListener("scrollend", () => {
            element.dataset.pageUpSettled = "true";
          }, { once: true });
        });
        await port.press("PageUp");
        await expect.poll(async () => (await geometry(page)).distance)
          .toBeGreaterThan(200);
        await expect(port).toHaveAttribute("data-page-up-settled", "true");
        const before = (await geometry(page)).height;
        await port.evaluate((element) => {
          const expand = document.querySelector<HTMLButtonElement>(
            '.otk-question-dock [aria-label="Show the question"]',
          )!;
          element.addEventListener("keydown", () => {
            element.addEventListener("scroll", () => expand.click(), {
              once: true,
            });
          }, { once: true });
        });
        await port.press("End");
        await expect(dock.getByRole("button", { name: "Hide the question" }))
          .toBeVisible();
        expect((await geometry(page)).height).toBeGreaterThan(before);
        await expectVisibleTail(page);
      } else if (kind === "long-question") {
        const body = dock.locator(".otk-surface-body");
        const description = dock.locator(".otk-surface-description");
        const start = await description.boundingBox();
        const scrollers = await dock.locator(".otk-scroll").evaluateAll((
          nodes,
        ) =>
          nodes.filter((el) => el.scrollHeight - el.clientHeight > 1)
            .map((el) => el.classList.contains("otk-surface-body"))
        );
        expect(scrollers).toEqual([true]);
        const options = body.locator("button[data-question-row]");
        await options.first().focus();
        for (let i = 1; i < 14; i++) await page.keyboard.press("ArrowDown");
        await expect(options.last()).toBeFocused();
        const visible = await options.last().evaluate((row) => {
          const port = row.closest(".otk-surface-body")!
            .getBoundingClientRect();
          const box = row.getBoundingClientRect();
          return box.top >= port.top - .5 && box.bottom <= port.bottom + .5;
        });
        expect(visible).toBe(true);
        expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        await expect(description).toBeVisible();
        expect(await description.boundingBox()).toEqual(start);
      }
    });
  }
}
