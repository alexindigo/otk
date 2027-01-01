// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page, WebSocketRoute } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { questions, seed, tool } from "../../pages/attention.ts";
import { focusNotifications, toast } from "../../pages/notifications.ts";

test.use({ profile: "contract-attention-native" });

test("attention.transient-help-releases-the-neighboring-control", {
  tag: ["@attention", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const current = await seed(state, "Transient help next to Add project");
  await openSession(state, page, current.id);
  const search = page.locator(".otk-inbox-search");
  const add = page.getByRole("button", { name: "Add project", exact: true });
  const help = page.locator(".otk-popover-tooltip:popover-open");
  await search.hover();
  await expect(help).toHaveText(
    "Search indexed sessions, notes, added documents and logs.",
  );
  const neighbor = (await add.boundingBox())!;
  const anchor = (await search.boundingBox())!;
  const surface = (await help.boundingBox())!;
  expect(
    Math.max(
      0,
      surface.y - anchor.y - anchor.height,
      anchor.y - surface.y - surface.height,
    ),
    "help stays at its anchor, not midway down the screen",
  ).toBeLessThan(anchor.height);
  expect(
    surface.y + surface.height <= anchor.y + 0.5 ||
      surface.y >= anchor.y + anchor.height - 0.5,
    "painted help clears the hovered anchor",
  ).toBe(true);
  await expect(help).toHaveCSS("pointer-events", "none");
  await page.screenshot({
    path: info.outputPath("help-beside-add-project.png"),
  });
  await page.mouse.move(neighbor.x + neighbor.width / 2, neighbor.y + 2);
  await expect(help).toHaveText((await add.getAttribute("aria-description"))!);
  await page.mouse.click(neighbor.x + neighbor.width / 2, neighbor.y + 2);
  await expect(help).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Add project", exact: true }))
    .toBeVisible();
});

async function watchUnderlay(card: Locator, inFlow = false) {
  return await card.evaluate((surface, inFlow) => {
    const { x, y, width, height } = surface.getBoundingClientRect();
    const button = document.createElement("button");
    button.id = "surface-click-witness";
    button.type = "button";
    button.setAttribute("aria-label", "Underlay witness");
    const topLayer = !!surface.closest(":popover-open, dialog:modal");
    Object.assign(button.style, {
      position: "fixed",
      left: `${x}px`,
      top: `${y}px`,
      width: `${width}px`,
      height: `${height}px`,
      // Native top-layer cards stay over all document layers. Don't let
      // unrelated app chrome eclipse this witness once that card is closed.
      zIndex: topLayer ? "2147483647" : "1",
      opacity: "0",
    });
    button.dataset.clicks = "0";
    button.addEventListener("click", (event) => {
      if (event.isTrusted) {
        button.dataset.clicks = String(+button.dataset.clicks! + 1);
      }
    });
    if (inFlow) {
      // Give the in-flow surface an explicit test underlay without moving it.
      (surface as HTMLElement).style.position = "relative";
      (surface as HTMLElement).style.zIndex = "2";
      surface.before(button);
    } else document.body.append(button);
    const grid = [0.15, 0.5, 0.85].flatMap((row) =>
      [0.15, 0.5, 0.85].map((column) => ({
        x: x + width * column,
        y: y + height * row,
      }))
    );
    for (const fraction of [0.2, 0.5, 0.8]) {
      grid.push({ x: x + width * fraction, y: y + 2 }, {
        x: x + width * fraction,
        y: y + height - 2,
      });
    }
    return grid.filter((p) =>
      p.x > 0 && p.x < innerWidth && p.y > 0 && p.y < innerHeight &&
      !Array.from(surface.querySelectorAll("button, a[href], input, textarea"))
        .some((node) => {
          const r = node.getBoundingClientRect();
          return p.x >= r.left && p.x < r.right && p.y >= r.top &&
            p.y < r.bottom;
        })
    );
  }, inFlow);
}

async function probeCard(page: Page, card: Locator, options: {
  inFlow?: boolean;
  beforeClick?(point: { x: number; y: number }): Promise<void>;
  uncover(): Promise<void>;
}) {
  await expect(card).toBeVisible();
  const points = await watchUnderlay(card, options.inFlow);
  expect(points.length, "non-interactive card grid").toBeGreaterThan(1);
  const underlay = page.locator("#surface-click-witness");
  try {
    for (const point of points) {
      await options.beforeClick?.(point);
      await expect(card).toBeVisible();
      await page.mouse.click(point.x, point.y);
    }
    await expect.soft(underlay).toHaveAttribute("data-clicks", "0");
    await options.uncover();
    await expect(card).toBeHidden();
    // Escape can put keyboard focus back on the trigger and open its help.
    // The positive witness is for the uncovered plane, not that new surface.
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await page.keyboard.press("Escape");
    expect(
      await underlay.evaluate(
        (witness, points) =>
          points.every(({ x, y }) =>
            document.elementFromPoint(x, y) === witness
          ),
        points,
      ),
      "the same grid covers the underlay",
    ).toBe(true);
    const previous = Number(await underlay.getAttribute("data-clicks"));
    // Playwright waits for the just-uncovered target to receive pointer events
    // after the native top layer has settled. This still sends a trusted click.
    await underlay.click();
    await expect(underlay).toHaveAttribute(
      "data-clicks",
      String(previous + 1),
    );
  } finally {
    await underlay.evaluate((el) => el.remove());
  }
}

async function stageServerUpdate(page: Page) {
  let socket: WebSocketRoute | undefined;
  let updated = false;
  await page.routeWebSocket("**/ws", (client) => {
    const server = client.connectToServer();
    socket = server;
    server.onMessage((bytes) => {
      const message = parseWsTestFrame(bytes);
      if (!updated || message.t !== "welcome") return client.send(bytes);
      message.sidecar.build = "surface-click-witness-update";
      client.send(JSON.stringify(message));
    });
  });
  return async () => {
    updated = true;
    await socket!.close();
  };
}

test("attention.floating-surfaces-own-clicks-on-their-copy-and-padding", {
  tag: ["@attention", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1100, height: 860 });
  const updateServer = await stageServerUpdate(page);
  const current = await seed(state, "Underlying conversation");
  await openSession(state, page, current.id);
  const search = page.locator(".otk-inbox-search");
  const tooltip = page.locator(
    ".otk-popover-tooltip:popover-open .otk-surface",
  );
  await test.step("passive tooltip passes clicks through its copy and padding", async () => {
    await search.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText(
      "Search indexed sessions, notes, added documents and logs.",
    );
    await page.screenshot({
      path: info.outputPath("help-over-conversation.png"),
    });
    await watchUnderlay(tooltip);
    const underlay = page.locator("#surface-click-witness");
    try {
      const points = await tooltip.evaluate((card) => {
        const range = document.createRange();
        range.selectNodeContents(card.querySelector(".otk-action-help")!);
        const { x, y, width, height } = range.getClientRects()[0];
        const box = card.getBoundingClientRect();
        const style = getComputedStyle(card);
        return [
          { x: x + width / 2, y: y + height / 2 },
          {
            x: box.left + parseFloat(style.borderLeftWidth) +
              parseFloat(style.paddingLeft) / 2,
            y: box.top + box.height / 2,
          },
        ];
      });
      for (const [i, { x, y }] of points.entries()) {
        // Hover help closes on anchor exit. Focus help with the pointer
        // already over the underlay so movement cannot dismiss it first.
        await page.mouse.move(x, y);
        await search.evaluate((button) =>
          button.focus({ focusVisible: true } as FocusOptions)
        );
        await expect(tooltip).toBeVisible();
        const region = i === 0 ? "copy" : "padding";
        expect(
          await underlay.evaluate(
            (witness, { x, y }) => document.elementFromPoint(x, y) === witness,
            { x, y },
          ),
          `${region} hit goes to the underlay while help is visible`,
        ).toBe(true);
        await underlay.evaluate((witness) => {
          const help = document.querySelector(".otk-popover-tooltip")!;
          const card = help.querySelector(".otk-surface")!;
          witness.removeAttribute("data-pressed-under-help");
          globalThis.addEventListener("pointerdown", (event) => {
            const { left, right, top, bottom } = card.getBoundingClientRect();
            witness.setAttribute(
              "data-pressed-under-help",
              String(
                event.isTrusted && event.target === witness &&
                  help.matches(":popover-open") &&
                  event.clientX > left && event.clientX < right &&
                  event.clientY > top && event.clientY < bottom,
              ),
            );
          }, { capture: true, once: true });
        });
        await page.mouse.down();
        await page.mouse.up();
        await expect(underlay).toHaveAttribute(
          "data-pressed-under-help",
          "true",
        );
        await expect(underlay).toHaveAttribute("data-clicks", String(i + 1));
        await expect(tooltip).toBeHidden();
      }
    } finally {
      await underlay.evaluate((el) => el.remove());
    }
  });

  await test.step("native menu", async () => {
    await page.locator(".otk-main").click({ button: "right" });
    await probeCard(page, page.locator(".otk-menu .otk-surface:visible"), {
      uncover: async () => await page.keyboard.press("Escape"),
    });
  });

  await test.step("interactive popover", async () => {
    await page.getByRole("button", { name: /^Display options/ }).click();
    await probeCard(
      page,
      page.locator(
        '.otk-popover-panel[aria-label="Display preferences"]:popover-open > .otk-surface',
      ),
      {
        uncover: async () => await page.keyboard.press("Escape"),
      },
    );
  });

  await test.step("modal dialog", async () => {
    await page.keyboard.press("Control+k");
    await probeCard(page, page.locator("dialog:modal .otk-surface"), {
      uncover: async () => await page.keyboard.press("Escape"),
    });
  });

  await test.step("question card in transcript flow", async () => {
    await tool(state, "question", { questions: [questions[0]] });
    await state.queue(["Question resolved"]);
    await state.product("session.prompt", {
      sessionID: current.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Ask a question in the current session" }],
    });
    try {
      const dock = page.locator(".otk-question-dock .otk-question-single");
      await dock.scrollIntoViewIfNeeded();
      await probeCard(page, dock, {
        inFlow: true,
        uncover: async () => {
          // Hide only the test surface, keeping the in-flow box and witness.
          await dock.evaluate((el) =>
            (el as HTMLElement).style.visibility = "hidden"
          );
        },
      });
    } finally {
      await answerQuestion(state, current.id);
    }
  });

  await test.step("system banner in the toast stack", async () => {
    await updateServer();
    const notice = page.locator('.otk-toast[data-variant="system"]');
    await expect(notice).toContainText("OTK was updated");
    await probeCard(page, notice.locator(".otk-surface"), {
      uncover: async () => {
        await notice.getByRole("button", { name: "Dismiss notification" })
          .click();
        await expect(notice).toHaveCount(0);
      },
    });
  });
});

async function answerQuestion(state: TestState, sessionID: string) {
  const [pending] = await state.product("question.list", { sessionID });
  if (pending) {
    await state.product("question.reply", {
      requestID: pending.id,
      answers: [["Typed"]],
    });
  }
}

test.describe("reply notice", () => {
  test.use({ profile: "contract-messages-running-layout" });
  test("messages.reply-notice-owns-clicks-in-its-in-flow-slot", {
    tag: ["@messages", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const { session } = await state.observe<{ session: string }>();
    await openSession(state, page, session);
    await expect(page.locator(".otk-response-progress")).toBeVisible();
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "fail",
    });
    const notice = page.locator(".otk-composer-notice");
    await probeCard(page, notice, {
      inFlow: true,
      uncover: async () => {
        await notice.evaluate((el) =>
          (el as HTMLElement).style.visibility = "hidden"
        );
      },
    });
  });
});

test.describe("reorder marker", () => {
  test.use({ profile: "contract-sessions-inbox" });
  test("sessions.pending-drop-marker-owns-clicks-over-a-project-row", {
    tag: ["@sessions", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await state.product("layout.patch", { leftCollapsed: false });
    const frames = await wire(page);
    await page.goto(state.url);
    const rows = page.locator(
      '.otk-project-row[data-group="active"]:not(.is-subproject)',
    );
    await expect(rows.nth(2)).toBeVisible();
    const source = await rows.nth(2).locator(".otk-project-open").boundingBox();
    const target = await rows.nth(1).boundingBox();
    expect(source && target).toBeTruthy();
    const x = source!.x + source!.width / 2;
    const marker = page.locator(".otk-project-drop > span");
    frames.hold((frame, request) =>
      frame.t === "projects.order" || request?.method === "projects.move"
    );
    try {
      await page.mouse.move(x, source!.y + source!.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, target!.y + 3, { steps: 8 });
      await expect(marker).toBeVisible();
      await page.mouse.up();
      await expect.poll(() =>
        frames.held.some(({ request }) => request?.method === "projects.move")
      ).toBe(true);
      await probeCard(page, marker, {
        inFlow: true,
        uncover: async () => {
          await marker.evaluate((el) =>
            (el as HTMLElement).style.visibility = "hidden"
          );
        },
      });
    } finally {
      frames.release();
    }
    await expect(marker).toHaveCount(0);
  });
});

test("attention.toast-card-does-not-open-the-terminal-under-it", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const current = await seed(state, "Current conversation");
  const background = await seed(
    state,
    "Question waiting in the background for a release decision and a packaging review",
  );
  await page.setViewportSize({ width: 900, height: 860 });
  await openSession(state, page, current.id);
  await focusNotifications(page);
  await state.product("layout.patch", {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await expect(page.locator(".otk-app")).toHaveAttribute(
    "data-right-collapsed",
    "true",
  );
  // With a live transcript, the composer occupies its bottom dock.
  await state.queue(["Ready for the next instruction"]);
  await state.product("session.prompt", {
    sessionID: current.id,
    mode: "normal",
    parts: [{ kind: "text", text: "Start the selected conversation" }],
  });
  await expect(page.locator("[data-role=assistant] .otk-text")).toContainText(
    "Ready for the next instruction",
  );
  const terminalSlot = page.locator(".otk-composer-terminal-slot");
  const terminal = terminalSlot.getByRole("button", { name: "Open terminal" });
  await expect(terminal).toBeVisible();
  await tool(state, "question", { questions: [questions[0]] });
  await state.queue(["Question resolved"]);
  await state.product("session.prompt", {
    sessionID: background.id,
    mode: "normal",
    parts: [{ kind: "text", text: "Ask an off-screen question" }],
  });
  const notice = page.locator(toast(background.id));
  const dismiss = notice.getByRole("button", { name: "Dismiss notification" });
  await expect(dismiss).toBeVisible();
  const card = notice.locator(".otk-surface").first();
  try {
    // 2.242 keeps notifications above the composer, so Terminal must work
    // with a toast still visible. 2.239 protects clicks on the painted card;
    // put the test button behind the toast instead of covering real Terminal.
    const geometry = [];
    for (const width of [900, 720, 600, 440]) {
      await page.setViewportSize({ width, height: 860 });
      await expect(card).toBeVisible();
      const toastBox = (await card.boundingBox())!;
      const terminalBox = (await terminal.boundingBox())!;
      geometry.push({ width, toast: toastBox, terminal: terminalBox });
      expect.soft(
        toastBox.y + toastBox.height,
        `${width}px: toast above Terminal`,
      )
        .toBeLessThanOrEqual(terminalBox.y);
    }
    await info.attach("placement-geometry", {
      body: JSON.stringify(geometry),
      contentType: "application/json",
    });
    const terminalBox = (await terminal.boundingBox())!;
    await page.mouse.click(
      terminalBox.x + terminalBox.width / 2,
      terminalBox.y + terminalBox.height / 2,
    );
    const hideTerminal = terminalSlot.getByRole("button", {
      name: "Hide terminal",
    });
    await expect(hideTerminal).toBeVisible();
    await expect(card).toBeVisible();
    await hideTerminal.click();
    await expect(terminal).toBeVisible();
    await page.setViewportSize({ width: 900, height: 860 });
    await probeCard(page, card, {
      uncover: async () => {
        await dismiss.click();
        await expect(notice).toHaveCount(0);
      },
    });
  } finally {
    await answerQuestion(state, background.id);
  }
});
