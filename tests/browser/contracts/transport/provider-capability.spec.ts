// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import type { HarnessInstance } from "@otk/protocol";

test.use({ profile: "contract-core" });
test("transport.providers-absent", {
  tag: ["@transport", "@contracts", "@isolated"],
}, async ({ isolatedState, page }) => {
  const frames = await wire(page);
  await page.goto(isolatedState.url);
  await expect.poll(() => frames.received.some((f) => f.t === "welcome"))
    .toBe(true);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings", exact: true }))
    .toBeVisible();
  await expect(page.getByRole("region", { name: "Providers", exact: true }))
    .toHaveCount(0);
  expect(
    frames.sent.some(({ frame }) =>
      frame.t === "request" && frame.method?.startsWith("providers.")
    ),
  ).toBe(false);
});

for (const many of [false, true]) {
  test(
    `transport.providers-instance-selector-${many ? "multiple" : "single"}`,
    {
      tag: ["@transport", "@contracts", "@isolated"],
    },
    async ({ isolatedState, page }) => {
      const targets: HarnessInstance[] = (many ? ["host", "other"] : ["host"])
        .map((id) => ({
          id,
          label: id === "host" ? "Host" : "Container",
          kind: "external",
          version: "fake",
          status: "connected",
          capabilities: ["providers"],
        }));
      const lists: (string | undefined)[] = [];
      await page.routeWebSocket("**/api/ws", (socket) => {
        const server = socket.connectToServer();
        server.onMessage((message) => {
          const frame = JSON.parse(message.toString());
          if (frame.t === "welcome" || frame.t === "harness") {
            if (frame.t === "welcome") {
              frame.roster = { default: "host", instances: targets };
            } else frame.target = targets[0];
            socket.send(JSON.stringify(frame));
          } else socket.send(message);
        });
        socket.onMessage((message) => {
          const frame = JSON.parse(message.toString());
          if (frame.t === "request" && frame.method?.startsWith("providers.")) {
            if (frame.method === "providers.list") {
              lists.push(frame.params.instance);
            }
            socket.send(JSON.stringify({
              t: "request.result",
              ref: frame.ref,
              seq: 1,
              outcome: {
                ok: true,
                result: frame.method === "providers.list" ? [] : null,
              },
            }));
          } else server.send(message);
        });
      });
      await page.goto(isolatedState.url);
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = page.getByRole("region", {
        name: "Settings",
        exact: true,
      });
      const selector = settings.getByRole("button", {
        name: /^Harness instance:/,
      });
      await expect(
        settings.getByRole("region", { name: "Providers", exact: true }),
      ).toBeVisible();
      if (!many) {
        await expect(selector).toHaveCount(0);
        await expect.poll(() => lists).toEqual([undefined]);
        return;
      }
      await expect(selector).toHaveAccessibleName("Harness instance: Host");
      await expect.poll(() => lists).toEqual(["host"]);
      await selector.click();
      await page.getByRole("option", { name: "Container", exact: true })
        .click();
      await expect(selector).toHaveAccessibleName(
        "Harness instance: Container",
      );
      await expect.poll(() => lists).toEqual(["host", "other"]);
    },
  );
}
