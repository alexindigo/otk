// SPDX-License-Identifier: LGPL-3.0-only
import type {
  HarnessInstance,
  ProgramsFrame,
  ProjectOrderFrame,
} from "@otk/protocol";
import composition from "../../../fixtures/adapter-composition.json" with {
  type: "json",
};
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "sessions-tasks" });

test("sessions.new-session-adapter-menu", {
  tag: ["@sessions", "@menus", "@isolated"],
}, async function adapterMenu({ isolatedState: state, page }, info) {
  const stream = await wire(page);
  const assigned = await seed(state, "Assigned session");
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Existing task",
    sessions: [assigned.id],
  });
  await openSession(state, page, assigned.id);
  let published: ProgramsFrame | undefined;
  let projectID: string | undefined;
  function latest(kind: string) {
    return stream.received.filter(function matching(frame) {
      return frame.t === kind;
    }).at(-1);
  }
  await expect.poll(function selectProjectAndPolicy() {
    published = latest("programs") as ProgramsFrame | undefined;
    const order = latest("projects.order") as ProjectOrderFrame | undefined;
    projectID = order?.projects.find(function inCheckout(project) {
      return project.directories.includes(state.directory);
    })?.id;
    return !!(published && projectID);
  }).toBe(true);
  const scope = { kind: "project", id: projectID! } as const;
  const profile = "adapter-menu-profile";
  const template = "menu-fixture";
  const desired = { mode: "container", scope, template } as const;
  stream.fault({
    ...published!,
    revision: published!.revision + 1,
    profiles: [{
      key: profile,
      instance: profile,
      label: "Workbench",
      template,
      scope,
      scopes: [scope],
      status: "running",
      sessions: 1,
      controls: true,
    }],
    execution: [
      ...published!.execution?.filter(function otherScope(row) {
        return row.scope.kind !== scope.kind || row.scope.id !== scope.id;
      }) ?? [],
      {
        scope,
        setting: { mode: "container", template },
        desired,
        targetProfile: profile,
      },
    ],
  });
  const first: HarnessInstance = {
    id: profile,
    kind: "first",
    label: "Workbench",
    displayName: composition.primary.displayName,
    version: "1",
    status: "connected",
    container: { status: "running" },
    capabilities: [],
  };
  const second: HarnessInstance = {
    ...first,
    id: "another-instance",
    profileID: profile,
    kind: "second",
    displayName: composition.secondary.displayName,
  };
  stream.fault({ t: "harness", state: "connected", target: first });
  stream.fault({
    t: "harness",
    state: "connected",
    target: { ...second, status: "reconnecting" },
  });
  const button = page.locator(".otk-breadcrumb-row").getByRole("button", {
    name: "New session in this task",
  });
  await expect(button).toBeVisible();
  await expect(button).not.toHaveAttribute("aria-expanded", "false");
  stream.fault({ t: "harness", state: "connected", target: second });
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "New session" });
  const firstRow = menu.getByRole("menuitem", {
    name: composition.primary.menuLabel,
  });
  const secondRow = menu.getByRole("menuitem", {
    name: composition.secondary.menuLabel,
  });
  await expect(menu.getByRole("menuitem")).toHaveText([
    composition.primary.menuLabel,
    composition.secondary.menuLabel,
  ]);
  await expect(firstRow).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(secondRow).toBeFocused();
  // Fresh publications must update rows without replacing their focus targets.
  const renamed = `${second.displayName} fixture`;
  stream.fault({
    t: "harness",
    state: "connected",
    target: { ...second, displayName: renamed },
  });
  await expect(menu.getByRole("menuitem", { name: `New session (${renamed})` }))
    .toBeFocused();
  stream.fault({ t: "harness", state: "connected", target: second });
  await expect(secondRow).toBeFocused();
  if (process.env.OTK_CAPTURE_ADAPTER_MENU === "1") {
    await page.screenshot({ path: info.outputPath("adapter-menu-dark.png") });
    await page.keyboard.press("Escape");
    await state.product("prefs.set", { key: "theme", value: "otk-light" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-light",
    );
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await expect(firstRow).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(secondRow).toBeFocused();
    await page.screenshot({ path: info.outputPath("adapter-menu-linen.png") });
  }
  await page.keyboard.press("Escape");
  await expect(menu).not.toBeVisible();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(firstRow).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(secondRow).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(function selectedInstance() {
    return stream.sent.find(function create({ frame }) {
      return frame.method === "tasks.createSession";
    })?.frame.params?.instance;
  }).toBe(second.id);
});
