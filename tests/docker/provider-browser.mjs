// SPDX-License-Identifier: LGPL-3.0-only
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [a, b, h, check, port] = process.argv.slice(2);
const browser = await chromium.launch();
const shots = process.env.OTK_PROVIDER_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  reducedMotion: "reduce",
  permissions: ["clipboard-read", "clipboard-write"],
});
context.setDefaultTimeout(10_000);

const button = (parent, name) =>
  parent.getByRole("button", { name, exact: true });
const row = (page) =>
  page.getByRole("article", { name: "Fixture Cloud", exact: true });
const mcp = (page) =>
  page.getByRole("article", { name: "Fixture Workspace", exact: true });
const providers = (page) =>
  page.getByRole("region", { name: "Providers", exact: true });
const dialog = (page) =>
  page.getByRole("dialog", { name: "Connect Fixture Cloud", exact: true });
const portState = async (value) =>
  await expect.poll(async () => (await fetch(check)).text()).toBe(value);
async function open(page) {
  await button(page, "Settings").click();
  await expect(mcp(page).getByText("Sign-in needed", { exact: true }))
    .toBeVisible();
  await expect(mcp(page).getByText("Fixture Workspace (MCP)", { exact: true }))
    .toBeVisible();
  await expect(row(page)).toHaveCount(0);
  await expect(providers(page).getByRole("article")).toHaveCount(1);
}
async function load(url) {
  const page = await context.newPage();
  await page.goto(url);
  await open(page);
  return page;
}
async function capture(page, theme, state) {
  if (shots) {
    if (state === "list") {
      await page.getByRole("heading", { name: "Providers", exact: true })
        .evaluate((heading) => heading.scrollIntoView({ block: "start" }));
    }
    await page.screenshot({
      path: join(shots, `providers-${state}-${theme}.png`),
      animations: "disabled",
    });
  }
}
async function changeOfferedMethod(page, method) {
  const url = new URL("/method", check);
  url.searchParams.set("value", method);
  assert.equal((await fetch(url, { method: "POST" })).status, 204);
  await button(page, "Close settings").click();
  await button(page, "Settings").click();
  await expect(button(page, "Add provider")).toBeVisible();
}
async function onlyMethod(page, submit = "Start sign-in") {
  const d = dialog(page);
  await expect(d.getByRole("button", { name: /Connection method/ }))
    .toHaveCount(0);
  await expect(button(d, submit)).toBeVisible();
}
async function searchProvider(page, query = "Fixture Cloud") {
  await button(page, "Add provider").click();
  await page.getByRole("combobox", { name: "Search providers" }).fill(query);
  const option = page.getByRole("option", { name: /^Fixture Cloud/ });
  await expect(option).toBeVisible();
  return option;
}
async function pickProvider(page, query) {
  await (await searchProvider(page, query)).click();
}
async function rowAction(page, account, action) {
  await button(row(page), `Provider actions for ${account}`).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
async function begin(page) {
  await pickProvider(page);
  await onlyMethod(page);
  await button(dialog(page), "Start sign-in").click();
}
async function authorize(page, callbackHost) {
  const d = dialog(page);
  const pending = page.waitForEvent("popup");
  await d.getByRole("link", { name: "Open sign-in page" }).click();
  const popup = await pending;
  await expect(popup.getByText("Fixture sign-in accepted")).toBeVisible();
  assert.equal(new URL(popup.url()).hostname, callbackHost);
  await popup.close();
  await expect(d.getByText("Connected", { exact: true })).toBeVisible();
  await button(d, "Done").click();
  await expect(row(page).getByText("Connected", { exact: true })).toBeVisible();
  await portState("free");
}
try {
  const one = await load(a), two = await load(b);
  await pickProvider(one, "otk-fixture");
  await onlyMethod(one);
  await button(dialog(one), "Start sign-in").click();
  await expect(dialog(one).getByRole("link", { name: "Open sign-in page" }))
    .toBeVisible();
  await portState("busy");

  await begin(two);
  await expect(
    dialog(two).getByText(
      `Sign-in port ${port} is already in use by otk-oc-oauth-first.`,
      { exact: false },
    ),
  ).toBeVisible();
  await authorize(one, "localhost"); // Container's localhost resolves to IPv6.
  await button(dialog(two), "Start sign-in").click();
  await authorize(two, "localhost"); // This provider listens only on IPv4.

  await changeOfferedMethod(one, "key");
  await rowAction(one, "Fixture Cloud", "Connect another account");
  await onlyMethod(one, "Connect");
  const key = dialog(one).locator('input[name="key"]');
  await expect(key).toHaveAccessibleName("API key");
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("fixture-key");
  await button(dialog(one), "Connect").click();
  await expect(dialog(one).getByText("Connected", { exact: true }))
    .toBeVisible();
  await button(dialog(one), "Done").click();
  await expect(row(one).getByText("Saved account", { exact: true }))
    .toHaveCount(1);
  await expect(button(row(one), "Remove")).toHaveCount(0);
  await rowAction(one, "Fixture Cloud", "Rename");
  await one.getByRole("dialog").getByLabel("Name", { exact: true }).fill(
    "Fixture API key",
  );
  await button(one.getByRole("dialog"), "Save name").click();
  await expect(row(one).getByText("Fixture API key", { exact: true }))
    .toBeVisible();
  await button(row(one), "Account actions for Fixture Cloud").click();
  await one.getByRole("menuitem", { name: "Make active", exact: true }).click();
  await button(one.getByRole("dialog"), "Make active").click();
  await expect(button(row(one), "Account actions for Fixture API key"))
    .toBeVisible();
  await button(row(one), "Account actions for Fixture API key").click();
  await one.getByRole("menuitem", { name: "Remove", exact: true }).click();
  await button(one.getByRole("dialog"), "Remove account").click();
  await expect(row(one).getByText("Saved account", { exact: true }))
    .toHaveCount(0);
  await expect(providers(one).getByRole("article")).toHaveCount(2);
  await capture(one, "dark", "list");
  await changeOfferedMethod(one, "device");
  const connected = await searchProvider(one);
  await expect(connected.getByText("Connected", { exact: true })).toBeVisible();
  await capture(one, "dark", "picker");
  await connected.click();

  await onlyMethod(one);
  await button(dialog(one), "Start sign-in").click();
  await expect(dialog(one).getByText("DEMO-1234", { exact: true }))
    .toBeVisible();
  await capture(one, "dark", "device-code");
  await button(dialog(one), "Copy").click();
  await expect.poll(() => one.evaluate(() => navigator.clipboard.readText()))
    .toBe("DEMO-1234");
  await button(dialog(one), "Cancel").click();

  await changeOfferedMethod(two, "browser");
  const host = await load(h);
  await begin(host);
  await authorize(host, "127.0.0.1");

  // Modal abandonment must release the listening port without completing auth.
  await begin(two);
  await expect(dialog(two).getByRole("link", { name: "Open sign-in page" }))
    .toBeVisible();
  await portState("busy");
  await two.keyboard.press("Escape");
  await expect(dialog(two)).toHaveCount(0);
  await portState("free");

  if (shots) {
    await changeOfferedMethod(one, "device");
    await one.keyboard.press("Control+k");
    await one.locator("input[name=command-search]").fill("Choose theme");
    await one.locator('[data-command="theme.open"]').click();
    await one.locator('[data-theme-choice="otk-light"]').click();
    await button(one, "Save theme").click();
    await expect(one.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-light",
    );
    await row(one).scrollIntoViewIfNeeded();
    await capture(one, "linen", "list");
    const option = await searchProvider(one);
    await capture(one, "linen", "picker");
    await option.click();
    await onlyMethod(one);
    await button(dialog(one), "Start sign-in").click();
    await expect(dialog(one).getByText("DEMO-1234", { exact: true }))
      .toBeVisible();
    await capture(one, "linen", "device-code");
    await button(dialog(one), "Cancel").click();
  }
  assert.equal(await (await fetch(check)).text(), "free");
  console.log(
    "Provider browser proof: connected-only list and MCP sign-in, provider search, device code copy, independent pasta and host sign-in, collision, key/removal, abandonment, free callback port (zero retries)",
  );
} finally {
  await browser.close();
}
