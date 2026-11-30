// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessInstance, ProviderIntegration } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { Frame } from "../../fixtures/wire.ts";
import type { Page } from "@playwright/test";

test.use({ profile: "contract-core" });

const provider: ProviderIntegration = {
  id: "example",
  name: "Example provider",
  methods: [{ kind: "key", label: "API key" }],
  connections: [{
    kind: "credential",
    id: "example-account",
    label: "Example account",
    method: "key",
    needsAuth: false,
  }],
};

async function fixture(page: Page) {
  const target: HarnessInstance = {
    id: "host",
    label: "Host",
    kind: "external",
    version: "fake",
    status: "connected",
    capabilities: ["providers"],
  };
  const requests: { method: string; settle(outcome: unknown): void }[] = [];
  let changed: () => void;
  await page.routeWebSocket("**/api/ws", (socket) => {
    changed = () => socket.send(JSON.stringify({ t: "providers.changed" }));
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.t === "welcome") {
        frame.roster = { default: "host", instances: [target] };
        socket.send(JSON.stringify(frame));
      } else if (frame.t === "harness") {
        socket.send(JSON.stringify({ ...frame, target }));
      } else socket.send(message);
    });
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString()) as Frame;
      if (frame.t !== "request" || !frame.method?.startsWith("providers.")) {
        server.send(message);
        return;
      }
      const settle = (outcome: unknown) =>
        socket.send(JSON.stringify({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome,
        }));
      if (frame.method === "providers.watch") {
        settle({ ok: true, result: null });
      } else requests.push({ method: frame.method, settle });
    });
  });
  return {
    changed: () => changed(),
    async take(method: string) {
      await expect.poll(() => requests[0]?.method).toBe(method);
      const { settle } = requests.shift()!;
      return {
        ok: (result: unknown) => settle({ ok: true, result }),
        fail: (diagnosticID: string, details: string) =>
          settle({
            ok: false,
            error: {
              code: "providers.fixture",
              diagnosticID,
              diagnosticSource: "server",
              retry: "new-intent",
              facts: { reason: "The provider request was refused", details },
            },
          }),
      };
    },
  };
}

async function settings(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  return page.getByRole("region", { name: "Providers", exact: true });
}

async function failure(page: Page, title: string, id: string, details: string) {
  const cards = page.getByRole("region", { name: "Notifications", exact: true })
    .locator(".otk-toast");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText(title);
  await cards.getByRole("button", { name: "Details", exact: true }).click();
  // In a modal, the surface owner portals the panel beside the toast stack.
  const diagnostic = page.getByText(id, { exact: true });
  await expect(diagnostic).toBeVisible();
  await expect(page.getByText(details, { exact: true })).toBeVisible();
  await cards.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(cards).toHaveCount(0);
}

test("transport.providers-retain-rows-during-visible-refresh", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const first = await rpc.take("providers.list");
  await expect(panel.getByText("Loading providers...", { exact: true }))
    .toBeVisible();
  first.ok([provider]);
  await expect(panel.getByRole("heading", { name: provider.name }))
    .toBeVisible();
  rpc.changed();
  const next = await rpc.take("providers.list");
  const progress = panel.getByText("Refreshing providers...", { exact: true });
  await expect(progress).toBeVisible();
  await expect(panel.getByRole("heading", { name: provider.name }))
    .toBeVisible();
  next.ok([]);
  await expect(progress).toHaveCount(0);
  await expect(panel.getByText("No providers connected")).toBeVisible();
});

test("transport.providers-list-and-retry-failures-have-frame-details", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const first = await rpc.take("providers.list");
  first.fail("provider-list-id", "Initial inventory refused by the instance.");
  await failure(
    page,
    "Loading providers failed",
    "provider-list-id",
    "Initial inventory refused by the instance.",
  );
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const retry = panel.getByRole("button", {
    name: "Refresh providers",
    exact: true,
  });
  await retry.click();
  const next = await rpc.take("providers.list");
  await expect(panel.getByText("Refreshing providers...", { exact: true }))
    .toBeVisible();
  next.fail("provider-retry-id", "Retried inventory refused by the instance.");
  await failure(
    page,
    "Loading providers failed",
    "provider-retry-id",
    "Retried inventory refused by the instance.",
  );
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(retry).toBeEnabled();
});

test("transport.provider-account-and-sign-in-failures-stay-out-of-forms", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  (await rpc.take("providers.list")).ok([provider]);
  const actions = panel.getByRole("button", {
    name: `Provider actions for ${provider.name}`,
  });
  await actions.click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rename = page.getByRole("dialog", { name: "Rename: Example account" });
  await rename.getByRole("button", { name: "Save name", exact: true }).click();
  (await rpc.take("providers.account")).fail(
    "provider-account-id",
    "Account store refused the name.",
  );
  await failure(
    page,
    "Updating account failed",
    "provider-account-id",
    "Account store refused the name.",
  );
  await expect(rename.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await actions.click();
  await page.getByRole("menuitem", {
    name: "Connect another account",
    exact: true,
  }).click();
  const connect = page.getByRole("dialog", {
    name: `Connect ${provider.name}`,
  });
  await connect.getByLabel("API key", { exact: true }).fill("fixture-key");
  await connect.getByRole("button", { name: "Connect", exact: true }).click();
  (await rpc.take("providers.start")).fail(
    "provider-start-id",
    "This sign-in method was refused.",
  );
  await failure(
    page,
    "Connecting provider failed",
    "provider-start-id",
    "This sign-in method was refused.",
  );
  await expect(connect.getByRole("alert")).toHaveCount(0);
});
