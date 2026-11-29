// SPDX-License-Identifier: LGPL-3.0-only
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { recordToggle, revealAcquired } from "../../pages/transcript.ts";

test.use({ profile: "transport-shell" });
test("messages.native-source-loads-exactly-when-its-fold-opens", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120_000);
  // Hold or corrupt only Source reads, so loading and failure stay observable.
  await page.addInitScript(
    `window.sourceReads=[];window.sourceMode=sessionStorage.getItem("sourceMode")||"pass";window.releaseSource=()=>{};window.WebSocket=class extends WebSocket{send(value){const f=JSON.parse(value);if(f.t==="request"&&f.method==="source.get"){window.sourceReads.push(f.params.ref);if(window.sourceMode==="hold"){window.releaseSource=()=>super.send(value);return}if(window.sourceMode==="fail")return super.send(JSON.stringify({...f,params:{...f.params,ref:"v0:corrupted"}}))}return super.send(value)}}`,
  );
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Native source",
  });
  const v2 = state.controller.info!.version.startsWith("2.");
  if (v2) {
    // Acquire a settled native shell record from history. An already-exited
    // live row can still receive a newer Source revision during the hold.
    await state.product("session.shell", {
      sessionID: session.id,
      command: "echo native-source",
    });
  } else {
    // V1 synthetic context is still an inspectable native record.
    await state.native(`/session/${session.id}/message`, "POST", {
      noReply: true,
      parts: [
        { type: "text", text: "Source fixture" },
        { type: "text", text: "native-source", synthetic: true },
      ],
    });
  }
  await openSession(state, page, session.id);
  const open = async (button: import("@playwright/test").Locator) => {
    if (await button.getAttribute("aria-expanded") !== "true") {
      await button.click();
    }
    await expect(button).toHaveAttribute("aria-expanded", "true");
  };
  const records = v2
    ? '[data-native-record="opencode-v2/shell"]'
    : '[data-native-record="opencode-v1/text"]';
  await revealAcquired(page, records);
  const record = page.locator(records).first();
  await recordToggle(record).click();
  const source = record.locator(".otk-native-source");
  const toggle = source.getByRole("button", { name: "Source", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // A closed fold has read nothing and holds no raw source.
  expect(await page.evaluate("window.sourceReads.length")).toBe(0);
  await expect(source.locator(".otk-native-preview")).toHaveCount(0);
  const shoot = async (name: string) => {
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`source-${name}-${theme}.png`),
        fullPage: true,
      });
    }
  };
  await page.evaluate("window.sourceMode='hold'");
  await toggle.click();
  await expect(source.locator(".otk-tool-body")).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await expect(source).toContainText("Loading source");
  await expect.poll(() => page.evaluate("window.sourceReads.length")).toBe(1);
  await shoot("loading");
  await page.evaluate("window.sourceMode='pass';window.releaseSource()");
  await expect(source.locator(".otk-native-preview")).toContainText(
    "native-source",
  );
  await expect(source).toContainText("bytes");
  await expect(source.locator(".otk-tool-body")).toHaveAttribute(
    "aria-busy",
    "false",
  );
  await shoot("loaded");
  expect(await page.evaluate("window.sourceReads.length")).toBe(1);
  // Reopening, remounting the record and switching themes reuse the one
  // result the transcript owner keeps for this reference.
  await toggle.click();
  await toggle.click();
  const ownToggle = recordToggle(record);
  await ownToggle.click();
  await open(ownToggle);
  await expect(source.locator(".otk-native-preview")).toBeVisible();
  expect(await page.evaluate("window.sourceReads.length")).toBe(1);
  await page.evaluate("sessionStorage.setItem('sourceMode','fail')");
  await page.reload();
  await revealAcquired(page, records);
  const again = page.locator(records).first();
  const againToggle = recordToggle(again);
  await open(againToggle);
  const failed = again.locator(".otk-native-source");
  await open(failed.getByRole("button", { name: "Source", exact: true }));
  // The plugin says why and the next step fits opening a fold.
  const { card } = await expectOtkNotice(page, {
    title: "Loading source failed",
    kind: "error",
    lifetime: "timed",
    reason: /This source reference is no longer valid/,
    recovery: /Reload the conversation, then open Source again/,
    inspectDetails: async (details) => {
      await expect(details).not.toContainText("Review the target and input");
    },
  });
  const retry = failed.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  const unavailable = failed.getByText("Source unavailable", { exact: true });
  await expect(unavailable).toBeVisible();
  await expect(failed).not.toContainText(
    "This source reference is no longer valid",
  );
  await expect(failed.locator(".otk-native-preview")).toHaveCount(0);
  const note = await card.getAttribute("data-note");
  // A failed result is kept too: a remount shows it without reading or reporting again.
  await againToggle.click();
  await open(againToggle);
  await expect(retry).toBeVisible();
  await shoot("failed");
  expect(await page.evaluate("window.sourceReads.length")).toBe(1);
  await expect(card).not.toContainText("identical failures");
  await expect(unavailable).toBeVisible();
  await expect(failed.locator(".otk-native-preview")).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute("data-note", note!);
  // Retry is the only re-read; restored transport loads the exact source.
  await page.evaluate("window.sourceMode='pass'");
  await retry.click();
  await expect(failed.locator(".otk-native-preview")).toContainText(
    "native-source",
  );
  expect(await page.evaluate("window.sourceReads.length")).toBe(2);
});
