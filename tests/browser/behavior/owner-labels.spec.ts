// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectOrderFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";

test.use({ profile: "messages-private-home" });

test("sessions.explicit-host-placement-keeps-its-indicator", {
  tag: ["@sessions", "@composer"],
}, async ({ isolatedState: state, page }, info) => {
  const stream = await wire(page);
  const { session: inherited } = await state.product("tasks.createSession", {
    directory: state.directory,
  });
  await openSession(state, page, inherited.id);
  const icon = page.locator("[data-owner-kind]");
  await expect(icon).toHaveCount(0);
  const project = () => {
    const order = stream.received.filter(({ t }) => t === "projects.order").at(
      -1,
    ) as
      | ProjectOrderFrame
      | undefined;
    return order?.projects.find(({ directories }) =>
      directories.includes(state.directory)
    );
  };
  await expect.poll(() => project()?.id).toBeTruthy();
  const scope = { kind: "project", id: project()!.id } as const;
  await state.product("execution.set", { scope, mode: "host" });
  const { session: explicit } = await state.product("tasks.createSession", {
    directory: state.directory,
  });
  await state.product("execution.set", { scope, mode: "inherit" });
  await page.goto(`${state.url}/#/local/${explicit.id}`);
  await expect(page.getByRole("region", { name: "Transcript", exact: true }))
    .toHaveAttribute("aria-busy", "false");
  await expect(icon).toHaveCount(0);

  // Host kind/source above come from the real server and persisted claim. Only
  // the extra roster instances are synthetic; no fake session facts are sent.
  for (const id of ["work", "personal"]) {
    stream.fault({
      t: "harness",
      state: "connected",
      target: {
        id,
        kind: "opencode-v2",
        version: "2.2.6",
        label: id,
        status: "connecting",
        capabilities: [],
        container: { status: "stopped" },
      },
    });
  }
  const composer = page.locator(".otk-prompt").getByRole("img", {
    name: /^Host \(this server's opencode\)/,
  });
  await expect(composer).toHaveAttribute("data-owner-kind", "host-custom");
  const explicitRow = page.locator(
    `[data-session=${JSON.stringify(explicit.id)}]`,
  );
  const inheritedRow = page.locator(
    `[data-session=${JSON.stringify(inherited.id)}]`,
  );
  await expect(explicitRow.locator("[data-owner-kind]")).toHaveAttribute(
    "data-owner-kind",
    "host-custom",
  );
  await expect(inheritedRow).toBeVisible();
  await expect(inheritedRow.locator("[data-owner-kind]")).toHaveCount(0);
  await composer.hover();
  await expect(page.getByRole("tooltip")).toContainText("Set in this project");
  await expect(page.getByRole("tooltip")).toContainText("1 session");
  await expect(explicitRow.getByRole("img", { name: /^Host .*1 session/ }))
    .toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.move(2, 2);
  await page.keyboard.press("Tab");
  await composer.focus();
  await expect(page.getByRole("tooltip")).toContainText("Set in this project");
  await expect(composer).not.toHaveAttribute("aria-haspopup", /.+/);
  if (process.env.OTK_CAPTURE_MH17 === "1") {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: info.outputPath("owner-dark.png"),
      animations: "disabled",
    });
  }
});
