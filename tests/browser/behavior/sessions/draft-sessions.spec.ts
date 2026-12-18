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
import { newSessionInTask } from "../../pages/crumbs.ts";
import { seed, tool } from "../../pages/attention.ts";
import { samplePng } from "../../pages/inline-images.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";

test.use({ profile: "sessions-tasks" });

const TINY_PNG = samplePng(16, 16, 0);

test.describe("draft project permissions", () => {
  test.use({ profile: "project-settings" });

  test("sessions.draft-permission-policy-survives-promotion", {
    tag: ["@sessions", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const stream = await wire(page);
    const initial = await seed(state, "Permission policy seed");
    const { projectID, directory } = await state.product("session.get", {
      sessionID: initial.id,
    });
    await state.product("tasks.create", {
      directory,
      name: "Permission policy task",
      sessions: [initial.id],
    });
    await state.product("permission.project.set", {
      directory,
      projectID,
      enabled: true,
      expected: false,
    });
    await openSession(state, page, initial.id);
    await newSessionInTask(page).click();
    const shield = page.getByRole("button", {
      name: "Auto-approve",
      exact: true,
    });
    const choice = (name: string) =>
      page.getByRole("menuitem", { name, exact: true });
    await expect(shield).toHaveAttribute("aria-pressed", "true");
    await shield.click();
    await choice("Always ask").click();
    await expect(shield).toHaveAttribute("aria-pressed", "false");
    await page.reload();
    await expect(shield).toHaveAttribute("aria-pressed", "false");
    await shield.click();
    await expect(choice("Always ask")).toHaveAttribute("aria-pressed", "true");
    await choice("Use project setting").click();
    await expect(shield).toHaveAttribute("aria-pressed", "true");

    const previewRequests = () =>
      stream.sent.filter(({ frame }) => frame.method === "permission.preview")
        .length;
    const beforeProjectChange = previewRequests();
    await state.product("permission.project.set", {
      directory,
      projectID,
      enabled: false,
      expected: true,
    });
    await expect.poll(previewRequests).toBeGreaterThan(beforeProjectChange);
    await expect(shield).toHaveAttribute("aria-pressed", "false");
    await shield.click();
    await choice("Auto-accept").click();
    await expect(shield).toHaveAttribute("aria-pressed", "true");

    const input = promptBox(page);
    const shieldBefore = await shield.elementHandle();
    await tool(state, "bash", {
      command: "printf draft-permission",
      description: "First prompt permission witness",
    });
    await state.queue(["Draft permissions reply"]);
    await input.fill("Send with the draft permission override");
    stream.hold((frame) => frame.t === "approvals");
    try {
      await input.press("Enter");
      await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
      await expect(shield).toHaveAttribute("aria-pressed", "true");
      expect(
        await shield.evaluate((now, before) => now === before, shieldBefore),
      )
        .toBe(true);
      await expect(page.getByText("Draft permissions reply", { exact: true }))
        .toBeVisible();
      const creation = stream.sent.find(({ frame }) =>
        frame.method === "tasks.createSession"
      )?.frame;
      expect(creation?.params?.permissionAuto).toBe(true);
      expect(
        stream.sent.some(({ frame }) => frame.method === "permission.auto"),
      )
        .toBe(false);
      const sessionID = page.url().split("/").at(-1)!;
      const activity = await state.product("permission.activity", {
        sessionID,
      });
      expect(activity.entries.map(({ source, outcome }) => [source, outcome]))
        .toEqual([["auto", "confirmed"]]);
    } finally {
      stream.release();
    }
    await shield.click();
    await expect(choice("Auto-accept")).toHaveAttribute("aria-pressed", "true");
    await choice("Always ask").click();
    await expect(shield).toHaveAttribute("aria-pressed", "false");
  });
});

test("sessions.draft-composer-lifecycle-live-place-and-image-send", {
  tag: ["@sessions", "@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const stream = await wire(page);
  const initial = await seed(state, "Seed session");
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Existing task",
    sessions: [initial.id],
  });
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightView: "sessions",
  });
  await openSession(state, page, initial.id);

  // 1. New task `+` creates a selectable client-side draft tab with 0 server tasks / sessions.
  await page.locator(".otk-task-new").click();
  await page.locator("input[name=taskName]").fill("Client draft tab");
  await page.locator("dialog button[type=submit]").click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await expect(page.getByRole("tab", { name: "Client draft tab" }))
    .toHaveAttribute("aria-selected", "true");
  expect(
    (await state.product("tasks.list", { directory: state.directory })).map((
      t,
    ) => t.name),
  ).toEqual(["Existing task"]);
  expect(
    stream.sent.filter(({ frame }) => frame.method === "tasks.createSession"),
  ).toHaveLength(0);

  // 2. Sessions panel `+` opens a centered project draft with 0 native sessions created.
  await page.locator(
    ".otk-panel-sessions .otk-panel-add, [aria-label='New session']",
  )
    .first().click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  expect(
    stream.sent.filter(({ frame }) => frame.method === "tasks.createSession"),
  ).toHaveLength(0);

  // 3. Breadcrumb `+` opens a task draft in the centered composer.
  await openSession(state, page, initial.id);
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  const pane = page.locator("section.otk-session-view");
  await expect(pane).toHaveClass(/\bis-empty\b/);
  const input = promptBox(page);
  const draftHandle = await input.elementHandle();

  // 4. Moving the project into a container updates the draft's container light and model list live without remounting.
  let published: ProgramsFrame | undefined;
  let projectID: string | undefined;
  await expect.poll(() => {
    published = stream.received.filter((f) => f.t === "programs").at(-1) as
      | ProgramsFrame
      | undefined;
    const order = stream.received.filter((f) => f.t === "projects.order")
      .at(-1) as ProjectOrderFrame | undefined;
    projectID = order?.projects.find((p) =>
      p.directories.includes(state.directory)
    )?.id;
    return !!(published && projectID);
  }).toBe(true);
  const scope = { kind: "project", id: projectID! } as const;
  const profile = "draft-live-profile";
  const template = "draft-live-template";
  stream.fault({
    ...published!,
    revision: published!.revision + 1,
    containerSettings: {
      setting: { program: "other", container: true, template },
      templates: [{ name: template, error: "Test template" }],
      restartRequired: false,
    },
    profiles: [{
      key: profile,
      instance: profile,
      label: "Live Container",
      template,
      templateLabel: "Live Container",
      scope,
      scopes: [scope],
      status: "running",
      sessions: 0,
      controls: true,
    }],
    places: [{
      id: profile,
      label: "Live Container",
      kind: "container",
      status: "running",
      epoch: 1,
    }],
    execution: [
      ...published!.execution?.filter((row) =>
        row.scope.kind !== scope.kind || row.scope.id !== scope.id
      ) ?? [],
      {
        scope,
        setting: { mode: "container", template },
        desired: { mode: "container", scope, template },
        targetProfile: profile,
        targetKind: "container-custom",
        parentScope: { kind: "other", id: "other" },
        label: "Live Container",
      },
    ],
  });
  const first: HarnessInstance = {
    id: profile,
    kind: "primary-live",
    adapterKind: "primary-live",
    label: "Live Container",
    displayName: composition.primary.displayName,
    place: profile,
    version: "1",
    status: "connected",
    container: { status: "running" },
    capabilities: ["prompt", "models", "catalogs", "files", "images"],
  };
  const second: HarnessInstance = {
    ...first,
    id: "secondary-live",
    profileID: profile,
    kind: composition.secondary.kind,
    adapterKind: composition.secondary.kind,
    displayName: composition.secondary.displayName,
    capabilities: ["prompt", "models", "catalogs", "images"],
  };
  stream.fault({ t: "harness", state: "connected", target: first });
  stream.fault({ t: "harness", state: "connected", target: second });
  await expect(page.locator(".otk-owner-indicator")).toHaveAttribute(
    "aria-label",
    /Live Container/,
  );
  // Composer DOM element did not remount on live container move.
  expect(await input.evaluate((now, before) => now === before, draftHandle))
    .toBe(true);

  // Unified model picker lists both adapters (including A14 default offer).
  await page.locator(".otk-model-trigger").click();
  const dialog = page.getByRole("listbox", { name: "Choose model" });
  await expect(
    dialog.getByRole("option", {
      name: `${composition.secondary.displayName} (default model)`,
    }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Restore host execution for the real local native Send check.
  stream.fault({
    ...published!,
    revision: published!.revision + 2,
  });
  await page.locator(".otk-model-trigger").click();
  await dialog.getByRole("option").getByText("scripted", { exact: true })
    .click();
  const model = pane.locator(".otk-composer-model-name");
  const provider = pane.locator(".otk-composer-provider");
  await expect(model).toHaveText("scripted");
  const providerLabel = await provider.innerText();

  // 5. Stage an image + text in the draft, Send -> creates native session without remounting composer and replaces URL.
  const fileInput = page.locator(
    'input[type="file"][aria-label="Attachments"]',
  );
  await fileInput.setInputFiles({
    name: "draft-shot.png",
    mimeType: "image/png",
    buffer: TINY_PNG,
  });
  await expect(
    page.getByRole("button", { name: "Remove Image 1", exact: true }),
  ).toBeVisible();
  await input.fill("First message with image from draft");
  await expectPrompt(input, "First message with image from draft");
  const beforeSend = await input.elementHandle();
  await state.queue(["Reply after draft send"]);
  await input.press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(pane).not.toHaveClass(/\bis-empty\b/);
  await expect(
    page.locator('[data-role="user"]').filter({
      hasText: "First message with image from draft",
    }),
  ).toBeVisible();
  await expect(page.getByText("Reply after draft send", { exact: true }))
    .toBeVisible();
  await expect(model).toHaveText("scripted");
  await expect(provider).toHaveText(providerLabel);
  expect(await input.evaluate((now, before) => now === before, beforeSend))
    .toBe(true);
});
