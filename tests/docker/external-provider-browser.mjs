// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [base, witness] = process.argv.slice(2);
const shots = process.env.OTK_PROVIDER_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch();

function button(parent, name) {
  return parent.getByRole("button", { name, exact: true });
}

async function capture(page, theme, state) {
  if (!shots) return;
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({
    path: join(shots, `external-provider-${theme}-${state}.png`),
    animations: "disabled",
    caret: "hide",
  });
}

async function loginProcess(state) {
  await expect.poll(async () => (await fetch(`${witness}/login`)).text()).toBe(
    state,
  );
}

async function catalog() {
  const response = await fetch(`${witness}/catalog`);
  expect(response.ok).toBe(true);
  return response.json();
}

async function open(page) {
  await button(page, "Add provider").click();
  await page.getByRole("combobox", { name: "Search providers" }).fill(
    "Claude Agent",
  );
  await page.getByRole("option", { name: /^Claude Agent/ }).click();
  return page.getByRole("dialog", {
    name: "Connect Claude Agent",
    exact: true,
  });
}

async function theme(page, id) {
  if (await page.locator("html").getAttribute("data-otk-theme") === id) return;
  await page.keyboard.press("Control+k");
  await page.locator("input[name=command-search]").fill("Choose theme");
  await page.locator('[data-command="theme.open"]').click();
  await page.locator(`[data-theme-choice="${id}"]`).click();
  await button(page, "Save theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
}

async function verify(page, name) {
  const row = page.getByRole("article", { name: "Claude Agent", exact: true });
  const dialog = await open(page);
  await expect(
    dialog.getByText("Uses Claude Code's own sign-in in this container", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(dialog.getByText("Sign-in needed", { exact: true }))
    .toBeVisible();
  await expect(dialog.getByText("Connected", { exact: true })).toHaveCount(0);
  await capture(page, name, "sign-in-needed");
  await button(dialog, "Sign in").click();
  const terminal = dialog.getByRole("region", { name: "Sign-in terminal" });
  await expect(terminal).toBeVisible();
  await loginProcess("open");
  expect(await catalog()).toEqual({ connections: 0, models: [] });
  await button(dialog, "Cancel").click();
  await expect(dialog).toHaveCount(0);
  await loginProcess("closed");
  expect(await (await fetch(`${witness}/unrelated`)).text()).toBe("running");
  await expect(row).toHaveCount(0);
  await open(page);
  await button(dialog, "Sign in").click();
  await expect(terminal).toBeVisible();
  await loginProcess("open");
  const input = terminal.locator("textarea");
  await expect(input).toBeFocused();
  await capture(page, name, "terminal-open");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  await capture(page, name, "signed-in");
  await button(dialog, "Done").click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
  await expect(row).toHaveCount(1);
  await expect.poll(catalog).toEqual({
    connections: 1,
    models: [{ id: "opus", context: 1_000_000 }],
  });
}

async function verifyAntigravity(page, name, loginText) {
  const row = page.getByRole("article", {
    name: "Antigravity CLI (agy)",
    exact: true,
  });
  await expect(row.getByText("Sign-in needed", { exact: true })).toBeVisible();
  await capture(page, name, "providers-tools");
  const previous = loginText.count();
  await button(row, "Sign in").click();
  const dialog = page.getByRole("dialog", {
    name: "Sign in to Antigravity CLI (agy)",
    exact: true,
  });
  const terminal = dialog.getByRole("region", { name: "Sign-in terminal" });
  await expect(terminal.locator("textarea")).toBeFocused();
  await expect.poll(loginText.count).toBeGreaterThan(previous);
  await page.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  );
  await capture(page, name, "antigravity-dialog");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  await button(dialog, "Done").click();
  await expect(row.getByText("Signed in", { exact: true })).toBeVisible();
  expect(await (await fetch(`${witness}/other-tool`)).text()).toBe(
    "signed-out",
  );
}

function observeTerminalOutput(page, text) {
  let matches = 0;
  const sockets = new Set();
  const receive = ({ payload }) => {
    if (Buffer.isBuffer(payload) && payload.subarray(4).includes(text)) {
      matches++;
    }
  };
  const connected = (socket) => {
    sockets.add(socket);
    socket.on("framereceived", receive);
  };
  page.on("websocket", connected);
  return {
    count: () => matches,
    dispose() {
      page.off("websocket", connected);
      for (const socket of sockets) socket.off("framereceived", receive);
    },
  };
}

async function verifyStalledProbe(page) {
  expect((await fetch(`${witness}/stall`, { method: "POST" })).ok).toBe(true);
  try {
    const dialog = await open(page);
    await expect(
      dialog.getByText("Signed in", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Checking... (last: Signed in)", { exact: true }),
    ).toHaveCount(0);
    await button(dialog, "Cancel").click();
    await expect(
      page.getByRole("article", { name: "Antigravity CLI (agy)", exact: true }),
    ).toBeVisible();
  } finally {
    expect((await fetch(`${witness}/unstall`, { method: "POST" })).ok).toBe(
      true,
    );
  }
}

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  });
  const loginText = observeTerminalOutput(
    page,
    "Antigravity sign-in (fixture)",
  );
  await page.goto(base);
  await theme(page, "otk-dark");
  await button(page, "Settings").click();
  await verify(page, "dark");
  await verifyAntigravity(page, "dark", loginText);
  await verifyStalledProbe(page);
  if (shots) {
    expect((await fetch(`${witness}/reset`, { method: "POST" })).ok).toBe(true);
    await page.reload();
    await theme(page, "otk-light");
    await button(page, "Settings").click();
    await verify(page, "linen");
    await verifyAntigravity(page, "linen", loginText);
  }
  loginText.dispose();
} finally {
  await browser.close();
}
