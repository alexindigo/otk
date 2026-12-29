// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import type { CatalogChunk, ServerFrame } from "@otk/protocol";
import { expect, test } from "../../fixtures/evidence.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import {
  clipboard,
  contextMenu,
  copied,
  pick,
  rightClick,
} from "../../pages/menus.ts";
import { nativeIdle } from "../../pages/transcript.ts";

function transcript(page: Page) {
  return page.getByRole("region", { name: "Transcript", exact: true });
}

async function openOverflowingSession(state: TestState, page: Page) {
  await page.setViewportSize({ width: 1280, height: 480 });
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Native wheel transcript",
  });
  await state.queue([
    Array.from({ length: 70 }, (_, n) => `Scroll fixture paragraph ${n}.`)
      .join("\n\n"),
  ]);
  await state.native(`/session/${id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: "Generate a scrollable reply." }],
  });
  await openSession(state, page, id);
  const pane = transcript(page);
  await expect(pane.getByText("Scroll fixture paragraph 69.")).toBeVisible();
  await nativeIdle(state, id);
  await pane.focus();
  await page.keyboard.press("PageUp");
  await expect.poll(() =>
    pane.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  ).toBeGreaterThan(120);
  return id;
}

async function extendModelCatalog(page: Page) {
  await page.routeWebSocket("**/api/ws", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = parseWsTestFrame<ServerFrame>(message);
      if (
        frame.t !== "catalog.chunk" || frame.kind !== "models" || !frame.last
      ) {
        socket.send(message);
        return;
      }
      const providerID = "wheel-fixture";
      const choices: Extract<CatalogChunk, { kind: "models" }>["items"] = [{
        kind: "provider",
        id: providerID,
        name: "Wheel fixture",
      }];
      for (let n = 0; n < 48; n++) {
        const suffix = String(n).padStart(2, "0");
        choices.push({
          kind: "model",
          providerID,
          model: {
            id: `wheel-${suffix}`,
            name: `Wheel model ${suffix}`,
            status: "active",
            variants: [],
            free: false,
          },
        });
      }
      frame.items.push(...choices);
      socket.send(JSON.stringify(frame));
    });
  });
}

function hitRows(port: Locator, selector: string) {
  return port.evaluate(
    (el, selector) =>
      Array.from(el.querySelectorAll(selector)).flatMap((row) => {
        const { x, y, width, height } = row.getBoundingClientRect();
        // Aim inside the label, avoiding trailing option actions and scrollbar rails.
        const point = { x: x + width / 4, y: y + height / 2 };
        const hit = document.elementFromPoint(point.x, point.y);
        return hit && row.contains(hit)
          ? [{ ...point, text: (row.textContent ?? "").trim() }]
          : [];
      }),
    selector,
  );
}

async function wheelRows(
  page: Page,
  port: Locator,
  selector: string,
  chrome: Locator[] = [],
  minimum = 0,
) {
  await expect.poll(async () => (await hitRows(port, selector)).length)
    .toBeGreaterThan(0);
  const visible = await hitRows(port, selector);
  const wanted = new Set(visible.map(({ text }) => text));
  const readTop = (locator: Locator) => locator.evaluate((el) => el.scrollTop);
  const fixedTops = () =>
    Promise.all(
      chrome.map((control) =>
        control.evaluate((el) => el.getBoundingClientRect().top)
      ),
    );
  const before = await readTop(port);
  const transcriptBefore = await readTop(transcript(page));
  const tops = await fixedTops();
  const owners = await port.evaluate((el) =>
    Array.from(el.closest(".otk-surface")!.querySelectorAll("*"))
      .filter((node) =>
        ["auto", "scroll"].includes(getComputedStyle(node).overflowY) &&
        node.scrollHeight > node.clientHeight
      ).map((node) => ({ target: node === el, className: node.className }))
  );
  expect.soft(owners.map(({ target }) => target), JSON.stringify(owners))
    .toEqual([true]);
  await page.evaluate(() =>
    globalThis.addEventListener("wheel", (event) => {
      document.documentElement.dataset.wheelDefaultPrevented = String(
        event.defaultPrevented,
      );
    }, { once: true, passive: true })
  );
  await page.mouse.move(visible[0].x, visible[0].y);
  await page.mouse.wheel(0, 480);
  await expect.soft(page.locator("html")).toHaveAttribute(
    "data-wheel-default-prevented",
    "false",
  );
  await expect.poll(() => readTop(port)).toBeGreaterThan(before + minimum);
  await expect.poll(async () =>
    (await hitRows(port, selector)).some(({ text }) => !wanted.has(text))
  ).toBe(true);
  for (const [index, top] of (await fixedTops()).entries()) {
    expect(Math.abs(top - tops[index])).toBeLessThanOrEqual(1);
  }
  expect(await readTop(transcript(page))).toBe(transcriptBefore);
  return (await hitRows(port, selector)).filter(({ text }) =>
    !wanted.has(text)
  );
}

test("menus.native-wheel-scrolls-the-model-listbox", {
  tag: ["@menus", "@contracts"],
}, async ({ state, page }) => {
  await extendModelCatalog(page);
  await openOverflowingSession(state, page);
  const trigger = page.getByRole("button", { name: /^Model:/ });
  await trigger.click();
  const listbox = page.getByRole("listbox", { name: "Choose model" });
  await expect.poll(async () =>
    Number(await listbox.getAttribute("data-acquired-count"))
  ).toBeGreaterThan(48);
  const later = await wheelRows(
    page,
    listbox,
    '[role="option"] .otk-picker-option',
    [
      page.getByRole("combobox", { name: "Search models..." }),
    ],
    100,
  );
  const choice = later.find(({ text }) => /^Wheel model \d\d$/.test(text));
  expect(choice).toBeDefined();
  const { x, y, text } = choice!;
  await page.mouse.click(x, y);
  await expect(listbox).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName(new RegExp(text));
});

test("menus.native-wheel-scrolls-the-task-picker-between-fixed-slots", {
  tag: ["@menus", "@contracts"],
}, async ({ state, page }) => {
  const tasks = new Map<string, string>();
  for (let n = 0; n < 36; n++) {
    const name = `Wheel task ${String(n).padStart(2, "0")}`;
    const task = await state.product("tasks.create", {
      directory: state.directory,
      name,
    });
    tasks.set(name, task.id);
  }
  const id = await openOverflowingSession(state, page);
  await rightClick(page, `[data-crumb="${id}"]`);
  await pick(page, "Add to task...");
  const listbox = page.getByRole("listbox", { name: "Add to task" });
  await expect(listbox).toHaveAttribute("data-acquired-count", "37");
  const later = await wheelRows(
    page,
    listbox,
    '[role="option"] .otk-picker-option',
    [
      page.getByRole("combobox", { name: "Find a task" }),
      page.getByRole("button", { name: "New task...", exact: true }),
    ],
  );
  const { x, y, text } = later[0];
  await page.mouse.click(x, y);
  await expect(listbox).toHaveCount(0);
  await expect.poll(async () =>
    (await state.product("tasks.list", { directory: state.directory }))
      .find(({ id }) => id === tasks.get(text))?.sessions
  ).toContain(id);
});

test("menus.native-wheel-scrolls-the-command-palette-under-its-search", {
  tag: ["@menus", "@contracts"],
}, async ({ state, page }) => {
  await openOverflowingSession(state, page);
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Commands" });
  await expect(dialog).toBeVisible();
  const list = dialog.getByRole("list");
  await wheelRows(page, list, "button[data-command]", [
    dialog.getByRole("textbox", { name: "Find a command" }),
  ]);
});

test("menus.native-wheel-scrolls-the-ordinary-command-menu-body", {
  tag: ["@menus", "@contracts"],
}, async ({ state, page }) => {
  await openOverflowingSession(state, page);
  await clipboard(page);
  const replies = () => hitRows(transcript(page), "[data-role=assistant] p");
  await expect.poll(async () => (await replies()).length).toBeGreaterThan(0);
  const { x, y } = (await replies()).at(-1)!;
  await page.mouse.click(x, y, { button: "right" });
  const menu = contextMenu(page);
  await expect(menu).toBeVisible();
  const body = menu.locator(
    "xpath=ancestor::*[contains(@class,'otk-surface-body')][1]",
  );
  const later = await wheelRows(page, body, '[role="menuitem"]');
  const copy = later.find(({ text }) => text === "Copy session title");
  expect(copy).toBeDefined();
  await page.mouse.click(copy!.x, copy!.y);
  await expect(menu).toHaveCount(0);
  await copied(page, "Native wheel transcript");
});
