// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { Frame } from "../../fixtures/wire.ts";
import type { Locator } from "@playwright/test";

test.use({ profile: "contract-core" });

async function expectLeftEdge(reference: Locator, ...aligned: Locator[]) {
  await expect(reference).toBeVisible();
  const box = (await reference.boundingBox())!;
  for (const target of aligned) {
    await expect(target).toBeVisible();
    expect(Math.abs((await target.boundingBox())!.x - box.x)).toBeLessThan(1);
  }
}

test("transport.adapter-settings-reflect-saved-and-applied-state", {
  tag: "@transport",
}, async function verifySettings({ page, isolatedState }) {
  const item = {
    kind: "fixture",
    label: "Fixture agent",
    description: "Starts a fixture agent.",
    enabled: false,
    applied: false,
    locked: false,
  };
  await page.routeWebSocket("**/api/ws", function setup(socket) {
    const server = socket.connectToServer();
    function publish() {
      socket.send(JSON.stringify({ t: "adapters", items: [item] }));
    }
    server.onMessage(function fromServer(message) {
      socket.send(message);
      if (JSON.parse(message.toString()).t === "welcome") publish();
    });
    socket.onMessage(function fromBrowser(message) {
      const frame = JSON.parse(message.toString()) as Frame;
      if (frame.t !== "request" || frame.method !== "adapters.set") {
        server.send(message);
        return;
      }
      const params = frame.params as { kind: string; enabled: boolean };
      expect(params).toEqual({ kind: item.kind, enabled: true });
      item.enabled = params.enabled;
      publish();
      socket.send(
        JSON.stringify({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome: { ok: true, result: null },
        }),
      );
    });
  });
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
  const toggle = section.getByRole("switch", { name: "Fixture agent" });
  await expect(toggle).not.toBeChecked();
  await expectLeftEdge(
    section.getByText(item.label, { exact: true }),
    section.getByText(item.description, { exact: true }),
  );
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(section.getByText("Changes take effect when OTK restarts."))
    .toBeVisible();
  item.applied = true;
  item.locked = true;
  await page.reload();
  const locked = page.getByRole("switch", { name: "Fixture agent" });
  if (!await locked.isVisible()) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  }
  await expect(locked).toBeChecked();
  await expect(locked).toBeDisabled();
  await expect(section.getByText("Set in configuration")).toBeVisible();
  await expect(section.getByText("Changes take effect when OTK restarts.")).not
    .toBeVisible();
});
