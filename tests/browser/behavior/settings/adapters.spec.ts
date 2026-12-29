// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { Frame } from "../../fixtures/wire.ts";
import type { Locator, Page } from "@playwright/test";
import type { AdapterSet, AdapterSetting, PublicFailure } from "@otk/protocol";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test.use({ profile: "contract-core" });

async function expectLeftEdge(reference: Locator, ...aligned: Locator[]) {
  await expect(reference).toBeVisible();
  const box = (await reference.boundingBox())!;
  for (const target of aligned) {
    await expect(target).toBeVisible();
    expect(Math.abs((await target.boundingBox())!.x - box.x)).toBeLessThan(1);
  }
}

async function routeAdapterSettings(
  page: Page,
  enabled: boolean,
  failure?: PublicFailure,
) {
  const item: AdapterSetting = {
    kind: "fixture",
    label: "Fixture agent",
    description: "Starts a fixture agent.",
    enabled,
    applied: enabled,
    locked: false,
  };
  const requests: AdapterSet[] = [];
  await page.routeWebSocket("**/api/ws", function setup(socket) {
    const server = socket.connectToServer();
    function publish() {
      socket.send(JSON.stringify({ t: "adapters", items: [item] }));
    }
    server.onMessage(function fromServer(message) {
      const frame = parseWsTestFrame<Frame>(message);
      if (frame.t === "adapters") return;
      socket.send(message);
      if (frame.t === "welcome") publish();
    });
    socket.onMessage(function fromBrowser(message) {
      const frame = parseWsTestFrame<Frame>(message);
      if (frame.t !== "request" || frame.method !== "adapters.set") {
        server.send(message);
        return;
      }
      const params = frame.params as unknown as AdapterSet;
      requests.push(params);
      const refused = failure &&
        (failure.code === "adapter.busy" || !params.force);
      if (!refused) {
        item.enabled = item.applied = params.enabled;
        publish();
      }
      socket.send(
        JSON.stringify({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome: refused
            ? { ok: false, error: failure }
            : { ok: true, result: null },
        }),
      );
    });
  });
  return { item, requests };
}

test("transport.adapter-settings-reflect-saved-and-applied-state", {
  tag: "@transport",
}, async function verifySettings({ page, isolatedState }) {
  const { item, requests } = await routeAdapterSettings(page, false);
  await page.goto(isolatedState.url);
  const open = page.getByRole("button", { name: "Open Settings", exact: true });
  const readout = page.getByText("No adapter is on yet.", { exact: true });
  await expectLeftEdge(
    page.getByRole("heading", { name: "Open Terminal Kit" }),
    readout,
    open,
  );
  const text = (await readout.boundingBox())!;
  expect((await open.boundingBox())!.y).toBeGreaterThanOrEqual(
    text.y + text.height,
  );
  await open.click();
  const section = page.getByRole("region", { name: "Adapters" });
  const toggle = page.getByRole("switch", { name: "Fixture agent" });
  await expect(toggle).not.toBeChecked();
  await expectLeftEdge(
    section.getByText(item.label, { exact: true }),
    section.getByText(item.description, { exact: true }),
  );
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(section.locator("label").filter({ has: toggle }))
    .not.toHaveAttribute("aria-busy", "true");
  expect(requests).toEqual([{ kind: item.kind, enabled: true }]);
  await expect(section.getByText(/take effect when OTK restarts/i)).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(readout).toHaveCount(0);

  item.locked = true;
  await page.reload();
  const locked = page.getByRole("switch", { name: "Fixture agent" });
  if (!await locked.isVisible()) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  }
  await expect(locked).toBeChecked();
  await expect(locked).toBeDisabled();
  await expect(section.getByText("Set in configuration")).toBeVisible();
});

for (const enabled of [false, true]) {
  const title = enabled ? "Switch adapter?" : "Turn off adapter?";
  const action = enabled ? "Switch anyway" : "Turn off anyway";
  const intent = enabled ? "switch" : "disable";
  test(`transport.adapter-unproven-${intent}-requires-confirmation`, {
    tag: "@transport",
  }, async function confirmToggle({ page, isolatedState }) {
    const reason = "Can't confirm Fixture agent is idle.";
    const { item, requests } = await routeAdapterSettings(page, !enabled, {
      code: "adapter.unproven",
      retry: "new-intent",
      diagnosticID: "unproven",
      facts: {
        reason,
        details: JSON.stringify({
          unproven: [{ id: "fixture", label: "Fixture agent" }],
        }),
      },
    });
    await page.goto(isolatedState.url);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const toggle = page.getByRole("switch", { name: item.label });
    const dialog = page.getByRole("dialog", { name: title, exact: true });
    const attempt = { kind: item.kind, enabled };
    await expect(toggle).toBeChecked({ checked: !enabled });
    await toggle.click();
    await expect(dialog.getByText(reason, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/Active work could not be verified/))
      .toBeVisible();
    await expect(page.locator(".otk-toast")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeChecked({ checked: !enabled });
    expect(requests).toEqual([attempt]);

    await toggle.click();
    await dialog.getByRole("button", { name: action, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeChecked({ checked: enabled });
    await expect(page.locator("label").filter({ has: toggle }))
      .not.toHaveAttribute("aria-busy", "true");
    expect(requests).toEqual([attempt, attempt, { ...attempt, force: true }]);
    await expect(page.locator(".otk-toast")).toHaveCount(0);
  });
}

test("transport.adapter-busy-keeps-adapter-on-and-shows-server-reason", {
  tag: "@transport",
}, async function busyAdapter({ page, isolatedState }) {
  const reason = "Fixture agent has an unseen finished session. View it first.";
  const { item, requests } = await routeAdapterSettings(page, true, {
    code: "adapter.busy",
    retry: "new-intent",
    diagnosticID: "busy",
    facts: { reason },
  });
  await page.goto(isolatedState.url);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const toggle = page.getByRole("switch", { name: item.label });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(page.locator(".otk-toast").getByText(reason, { exact: true }))
    .toBeVisible();
  await expect(page.getByRole("dialog", { name: "Turn off adapter?" }))
    .toHaveCount(0);
  await expect(toggle).toBeChecked();
  await expect(page.locator("label").filter({ has: toggle }))
    .not.toHaveAttribute("aria-busy", "true");
  expect(requests).toEqual([{ kind: item.kind, enabled: false }]);
});
