// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import type { ExecutionProfile, HarnessInstance } from "@otk/protocol";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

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
    async ({ isolatedState, page }, info) => {
      const dev = "p-91d9b29153578c8b4362";
      const qa = "p-1234567890abcdef1234";
      const ids = [dev, qa];
      const names = ["atmosphera-dev", "atmosphera-qa"];
      const profiles: ExecutionProfile[] = ids.map((id, i) => ({
        key: id,
        instance: id,
        scope: { kind: "program", id: names[i] },
        scopes: [],
        label: names[i],
        template: "dev-agents",
        templateLabel: "Dev agents",
        status: i === 0 ? "running" : "stopped",
        sessions: 0,
        controls: true,
      }));
      const targets: HarnessInstance[] =
        (many ? ["host", ...ids, "other"] : ["host"])
          .map((id) => ({
            id,
            label: id === "other" ? "Legacy Other" : id,
            kind: id === "host" ? "external" : "opencode-in-docker",
            container: id === "host" ? undefined : {
              status: id === dev ? "running" : "stopped",
            },
            version: "fake",
            status: id === "host" || id === dev ? "connected" : "reconnecting",
            capabilities: ["providers"],
          }));
      const lists: (string | undefined)[] = [];
      let legacyExists = true;
      await page.routeWebSocket("**/api/ws", (socket) => {
        const server = socket.connectToServer();
        server.onMessage((message) => {
          const frame = parseWsTestFrame(message);
          if (frame.t === "welcome" || frame.t === "harness") {
            if (frame.t === "welcome") {
              frame.roster = {
                default: "host",
                instances: targets.filter(({ id }) =>
                  legacyExists || id !== "other"
                ),
              };
            } else frame.target = targets[0];
            socket.send(JSON.stringify(frame));
          } else if (many && frame.t === "programs") {
            socket.send(JSON.stringify({ ...frame, profiles }));
          } else socket.send(message);
        });
        socket.onMessage((message) => {
          const frame = parseWsTestFrame(message);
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
      await expect(selector).toHaveAccessibleName(
        "Harness instance: This machine",
      );
      await expect.poll(() => lists).toEqual(["host"]);
      await selector.click();
      await expect(page.getByRole("option")).toHaveText([
        "This machine",
        "atmosphera-dev: Dev agents (Running)",
        "atmosphera-qa: Dev agents (Stopped)",
        "Unassigned container (legacy)",
      ]);
      await expect(page.locator("body")).not.toContainText(/p-[a-f0-9]{20}/);
      if (process.env.OTK_CAPTURE_INSTANCE_LABELS === "1") {
        await page.screenshot({ path: info.outputPath("providers-dark.png") });
        await page.keyboard.press("Escape");
        for (
          const [name, theme] of [["linen", "otk-light"], [
            "stone",
            "otk-light-stone",
          ]]
        ) {
          await isolatedState.product("prefs.set", {
            key: "theme",
            value: theme,
          });
          await expect(page.locator("html")).toHaveAttribute(
            "data-otk-theme",
            theme,
          );
          await selector.click();
          await page.getByRole("option", {
            name: "Unassigned container (legacy)",
            exact: true,
          }).waitFor();
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({
            path: info.outputPath(`providers-${name}.png`),
          });
          await page.keyboard.press("Escape");
        }
        await selector.click();
      }
      await page.getByRole("option", {
        name: "atmosphera-dev: Dev agents (Running)",
        exact: true,
      }).click();
      await expect(selector).toHaveAccessibleName(
        "Harness instance: atmosphera-dev: Dev agents (Running)",
      );
      await expect.poll(() => lists).toEqual(["host", dev]);
      legacyExists = false;
      await page.reload();
      if (!(await settings.isVisible())) {
        await page.getByRole("button", { name: "Settings", exact: true })
          .click();
      }
      await selector.click();
      await expect(page.getByRole("option")).toHaveText([
        "This machine",
        "atmosphera-dev: Dev agents (Running)",
        "atmosphera-qa: Dev agents (Stopped)",
      ]);
    },
  );
}
