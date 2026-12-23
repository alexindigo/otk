// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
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
      if (kind === "permission") {
        await expectVisibleTail(page);
        return;
      }

      const port = transcript(page);
      await expect(port.locator(".otk-question-dock")).toBeVisible();
      await expect(promptBox(page)).toBeEditable();
      await expect(page.locator(".otk-composer-dock"))
        .toHaveAttribute("data-composer-layout", "prompt");

      if (kind === "question") {
        const send = dock.getByRole("button", { name: "Send answer" });
        await expect(send).toBeInViewport();
        await port.press("Home");
        await expect(page.getByRole("button", { name: /Jump to latest/ }))
          .toBeVisible();
        await expect(send).not.toBeInViewport();
        await port.press("End");
        await expect.poll(() => distanceFromTail(page)).toBeLessThanOrEqual(1);
        await expect(send).toBeInViewport();
      } else {
        const options = dock.locator("button[data-question-row]");
        await options.first().focus();
        for (let i = 1; i < 14; i++) await page.keyboard.press("ArrowDown");
        await expect(options.nth(13)).toBeFocused();
        await expect(options.nth(13)).toBeInViewport({ ratio: 1 });
        await expect(promptBox(page)).toBeInViewport({ ratio: 1 });
      }
    });
  }
}

function distanceFromTail(page: Page) {
  return transcript(page).evaluate((port) =>
    port.scrollHeight - port.clientHeight - port.scrollTop
  );
}

const t1000 = {
  header: "Plugin model",
  question:
    "How should plugins attach to T1000? Out-of-process: each plugin is its own program; T1000 hands it frames by sharing the same memory (no copy, the way Alloy already hands frames to T1000) and sends events over a local socket; a crashing or slow plugin can't take down or stall the agent, plugins can be written in any language, and GPL codec libraries stay in the plugin's own process, separate from T1000's licensing. In-process: plugins are shared libraries loaded into T1000 through a C interface; simplest and fastest, but a plugin crash kills the agent's session and the plugin sees everything T1000 sees. Scripted: plugins run in an embedded sandbox (JS/WASM); safe, but too slow for frame work like video encoding.",
  options: [
    {
      label: "Out-of-process",
      description:
        "Share frames without copying. Run each codec separately so a slow or crashing plugin can't stall the agent.",
    },
    {
      label: "In-process",
      description:
        "Load a shared library through a C interface. Calls are fast, but a plugin crash ends the entire session.",
    },
    {
      label: "Scripted",
      description:
        "Use sandboxed JS or WASM for events and automation. Video encoding needs a faster path to the frames.",
    },
  ],
};

test("attention.t1000-question-and-options-fit-above-live-composer", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const session = await seed(state, "T1000");
  await openSession(state, page, session.id, {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await tool(state, "question", { questions: [t1000] });
  await state.queue(["The plugin will run out of process."]);
  await state.native(`/session/${session.id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: "Decide how T1000 plugins run" }],
  });
  const dock = transcript(page).getByRole("region", {
    name: "Pending question",
  });
  const input = promptBox(page);
  await expect(dock.getByText(t1000.question, { exact: true }))
    .toBeInViewport();
  await input.fill("Keep this independent composer draft");
  const options = dock.locator("button[data-question-row]");
  await expect(options).toHaveCount(3);
  const proof = await dock.evaluate((element) => {
    const view = element.closest(".otk-session-view")!;
    const port = element.closest(".otk-messages")!;
    const scrollport = port.getBoundingClientRect();
    const composer = view.querySelector(".otk-prompt")!.getBoundingClientRect();
    const question = element.querySelector(".otk-question-text")!;
    const range = document.createRange();
    range.selectNodeContents(question);
    return {
      lines: new Set(Array.from(range.getClientRects(), (rect) =>
        rect.top)).size,
      portBottom: scrollport.bottom,
      composerTop: composer.top,
      choices: Array.from(
        element.querySelectorAll("button[data-question-row]"),
        (row) => {
          const rect = row.getBoundingClientRect();
          const top = document.elementFromPoint(
            (rect.left + rect.right) / 2,
            (rect.top + rect.bottom) / 2,
          );
          return {
            label: row.textContent,
            aboveComposer: rect.bottom <= scrollport.bottom + .5,
            belowTop: rect.top >= scrollport.top - .5,
            hittable: row.contains(top),
          };
        },
      ),
    };
  });
  await info.attach("t1000-question-geometry", {
    body: JSON.stringify(proof, null, 2),
    contentType: "application/json",
  });
  expect(proof.lines).toBe(7);
  expect(proof.portBottom).toBeLessThanOrEqual(proof.composerTop + .5);
  for (const option of proof.choices) {
    expect(option, option.label ?? "Option").toMatchObject({
      aboveComposer: true,
      belowTop: true,
      hittable: true,
    });
  }
  await expect(input).toBeInViewport({ ratio: 1 });
  await info.attach("question-a3-t1000-pending", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await dock.getByRole("button", { name: /^Out-of-process/ }).click();
  await dock.getByRole("button", { name: "Send answer", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect(
    transcript(page).getByText("The plugin will run out of process.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(
    transcript(page).getByText("The plugin will run out of process.", {
      exact: true,
    }),
  ).toBeVisible();
  const record = transcript(page).getByRole("group", {
    name: "Question record",
  });
  await expect(record.locator(".otk-question-exchange-prompt p")).toHaveText(
    t1000.question,
  );
  await expect(record.locator(".otk-user-bubble")).toHaveText("Out-of-process");
  await expect(record.locator(".otk-question-exchange")).toHaveCount(1);
  await expect(record.getByRole("button")).toHaveCount(0);
  await expectPrompt(input, "Keep this independent composer draft");
  await info.attach("question-a3-t1000-answered", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});
