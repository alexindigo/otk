// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestState } from "../fixtures/test-state.ts";
import { openSession, wire } from "../fixtures/wire.ts";
import { prompt, seed, tool } from "../pages/attention.ts";
import { noticeCapture, rects, sameRects } from "../pages/notice-geometry.ts";
import type { RequestRef } from "@otk/protocol";
import { parseWsTestFrame } from "../../support/ws-frame.ts";

async function nativeProjectSession(state: TestState) {
  return await seed(state, "Project settings fixture");
}

test.use({ profile: "project-settings" });
test("projects.large-icon-save-survives-reload-and-delivers-once", {
  tag: ["@projects", "@visual"],
}, async ({ isolatedState: state, page }) => {
  const session = await nativeProjectSession(state);
  const sent: Pick<RequestRef, "clientID" | "window" | "key">[] = [];
  let forwarded = 0;
  let deliver: (() => void) | undefined;
  await page.routeWebSocket("**/api/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request" && frame.method === "project.update") {
        const { clientID, window, key } = frame.ref;
        sent.push({ clientID, window, key });
        deliver = () => {
          forwarded++;
          server.send(message);
        };
      } else server.send(message);
    });
  });
  await openSession(state, page, session.id);
  await page.locator(".otk-project-chip-trigger").click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const chooser = page.waitForEvent("filechooser");
  await dialog.getByRole("button", { name: "Upload image", exact: true })
    .click();
  const bytes = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/><!--${
      "a".repeat(4 * 1024 * 1024)
    }--></svg>`,
  );
  await (await chooser).setFiles({
    name: "large.svg",
    mimeType: "image/svg+xml",
    buffer: bytes,
  });
  await dialog.getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect.poll(() => sent.length).toBe(1);
  await page.reload();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual(sent[0]);
  deliver!();
  await expect.poll(() =>
    page.locator(".otk-project-chip-trigger img").evaluateAll((images) =>
      images.some((image) =>
        (image.getAttribute("src")?.length ?? 0) > 5_242_880
      )
    )
  ).toBe(true);
  await expect.poll(() =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .some((key) => key.startsWith('["otk.pending-project-settings.v1:'))
    )
  ).toBe(false);
  await page.reload();
  await expect(page.locator(".otk-project-chip-trigger img")).toBeVisible();
  expect(forwarded).toBe(1);
  expect(sent).toHaveLength(2);
});

test("projects.discard-review-keeps-editor-geometry", {
  tag: ["@projects", "@visual"],
}, async ({ isolatedState: state, page }) => {
  const session = await nativeProjectSession(state);
  await page.setViewportSize({ width: 1360, height: 900 });
  await openSession(state, page, session.id);
  for (const [theme, label] of [["otk-dark", "dark"], ["otk-light", "linen"]]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.locator(".otk-project-chip-trigger").click();
    await page.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Project name" });
    const close = dialog.getByRole("button", { name: /^Close / });
    const save = dialog.getByRole("button", { name: "Save changes" });
    await name.fill("Keep this name");
    const neighbours = [
      dialog.locator('input[name="projectName"]'),
      close,
      dialog.locator('form button[type="submit"]'),
    ];
    await expect(save).toBeEnabled();
    const before = await rects(...neighbours);
    await noticeCapture(page, `project-settings-editing-${label}`);
    for (const via of ["outside", "escape", "close"]) {
      if (via === "outside") await page.mouse.click(1, 1);
      else if (via === "escape") await page.keyboard.press("Escape");
      else await close.click();
      const keep = dialog.getByRole("button", { name: "Keep editing" });
      await expect(keep).toBeFocused();
      if (via === "outside") {
        await noticeCapture(page, `project-settings-discard-${label}`);
      }
      sameRects(before, await rects(...neighbours));
      await keep.click();
      await expect(name).toHaveValue("Keep this name");
    }
    await close.click();
    await dialog.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
});

test("projects.native-settings-update-chip-sidebar-and-menu-geometry", {
  tag: ["@projects", "@visual"],
}, async ({ isolatedState: state, page }, info) => {
  let refuseSave = false;
  const traffic = await wire(
    page,
    (frame) =>
      refuseSave && frame.method === "project.update"
        ? { ...frame, params: {} }
        : frame,
  );
  const session = await nativeProjectSession(state);
  await openSession(state, page, session.id);
  const original = await state.product("project.settings", {
    directory: state.directory,
  });
  expect(
    original.projectID,
    "Only mutate this fixture's project, never global native metadata",
  ).not.toBe("global");
  const chip = page.locator(".otk-project-chip-trigger");
  await chip.click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const settings = page.getByRole("dialog", { name: /^Project settings:/ });
  await expect(settings).toBeVisible();
  await expect(settings.getByText("Auto-accept permissions", { exact: true }))
    .toBeVisible();
  await settings.getByRole("textbox", { name: "Project name", exact: true })
    .fill("WP9 Native Project");
  await settings.getByRole("button", { name: "Blue color", exact: true })
    .click();
  await expect(
    settings.getByRole("button", { name: "Blue color", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await settings.getByRole("textbox", {
    name: "Worktree startup script",
    exact: true,
  }).fill("echo fixture-start");
  refuseSave = true;
  await settings.getByRole("button", { name: "Save changes", exact: true })
    .click();
  const failure = page.locator('.otk-toast[data-kind="error"]');
  await expect(failure).toHaveCount(1);
  await expect(failure).toContainText("Expected object");
  // The one app toast host follows an open dialog above its backdrop.
  await expect(settings.locator("form").getByRole("alert")).toHaveCount(0);
  await expect(
    settings.getByRole("textbox", { name: "Project name", exact: true }),
  )
    .toHaveValue("WP9 Native Project");
  await expect(chip).not.toContainText("WP9 Native Project");
  expect(traffic.sent.filter(({ frame }) => frame.method === "project.update"))
    .toHaveLength(1);
  await failure.getByRole("button", {
    name: "Dismiss notification",
    exact: true,
  })
    .click();
  await expect(failure).toHaveCount(0);
  refuseSave = false;
  await settings.getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect.poll(async () =>
    (await state.product("project.settings", { directory: state.directory }))
      .values
  ).toMatchObject({
    name: "WP9 Native Project",
    color: "blue",
    startScript: "echo fixture-start",
  });
  await expect(chip).toContainText("WP9 Native Project");
  await expect(
    page.locator(`[data-project="${state.directory}"] .otk-sidebar-title-text`),
  ).toHaveText("WP9 Native Project");
  const icon = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#3250df"/></svg>',
  );
  await settings.locator('input[type="file"]').setInputFiles({
    name: "fixture.svg",
    mimeType: "image/svg+xml",
    buffer: icon,
  });
  await expect(
    settings.getByRole("button", { name: "Remove icon", exact: true }),
  ).toBeVisible();
  await settings.getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(chip.locator("img")).toHaveAttribute(
    "src",
    /^data:image\/svg\+xml;base64,/,
  );
  await settings.getByRole("button", { name: "Remove icon", exact: true })
    .click();
  await settings.getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(chip.locator("img")).toHaveCount(0);
  // Dirty dismissal is retained unless the user explicitly discards.
  await settings.getByRole("textbox", { name: "Project name", exact: true })
    .fill("Unsaved");
  await settings.getByRole("button", { name: /^Close / }).click();
  await settings.getByRole("button", { name: "Keep editing", exact: true })
    .click();
  await expect(settings).toBeVisible();
  await expect(
    settings.getByRole("textbox", { name: "Project name", exact: true }),
  ).toHaveValue("Unsaved");
  await settings.getByRole("button", { name: /^Close / }).click();
  await settings.getByRole("button", { name: "Discard", exact: true })
    .click();
  await expect(settings).toBeHidden();
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await chip.click();
    const menu = page.locator(".otk-project-chip-menu :popover-open").first();
    await expect(menu).toBeVisible();
    const starts = await menu.locator(
      ".otk-project-chip-menu-row .otk-control-value-label",
    ).evaluateAll((labels) =>
      labels.filter((label) => label.getClientRects().length).map((label) =>
        label.getBoundingClientRect().left
      )
    );
    expect(starts.length).toBeGreaterThan(2);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: info.outputPath(`wp9-menu-${theme}.png`),
      fullPage: true,
      animations: "disabled",
    });
    await menu.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`wp9-settings-${theme}.png`),
      fullPage: true,
      animations: "disabled",
    });
    await page.getByRole("dialog").getByRole("button", { name: /^Close / })
      .click();
  }
  // The fixture is isolated; restoring still proves clearing every native field.
  await state.product("project.update", {
    ...original,
    patch: original.values,
  });
  await expect.poll(async () =>
    (await state.product("project.settings", { directory: state.directory }))
      .values
  ).toEqual(original.values);
});

test("projects.auto-accept-defers-to-native-and-session-rules", {
  tag: ["@projects", "@attention"],
}, async ({ isolatedState: state, page }, info) => {
  const root = await nativeProjectSession(state);
  const original = await state.product("project.settings", {
    directory: state.directory,
  });
  expect(original.projectID, "Native owns the prepared project").not.toBe(
    "global",
  );
  await state.product("project.update", {
    ...original,
    patch: { name: "Release tools" },
  });
  const other = await seed(state, "Manual release check");
  const helper = await seed(state, "Release helper", other.id);
  const traffic = await wire(page);
  await openSession(state, page, root.id);
  await page.locator(".otk-project-chip-trigger").click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const settings = page.getByRole("dialog");
  const projectPolicy = settings.getByRole("switch", {
    name: "Auto-accept permissions",
  });
  await expect(projectPolicy).not.toBeChecked();
  await projectPolicy.click();
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings.getByRole("button", { name: "Save changes" }))
    .toBeDisabled();
  await expect(projectPolicy).toBeChecked();
  const geometry = await projectPolicy.evaluate((input) => {
    const mark = input.getBoundingClientRect();
    const text = input.closest("label")!.querySelector(".otk-control-label")!
      .getBoundingClientRect();
    return {
      gap: text.left - mark.right,
      center: Math.abs(text.top + text.height / 2 - mark.top - mark.height / 2),
    };
  });
  expect(geometry.gap).toBeGreaterThan(0);
  expect(geometry.center).toBeLessThanOrEqual(1);
  const capture = async (stage: string) => {
    if (process.env.OTK_CAPTURE_PROJECT_AUTO !== "1") return;
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`auto-accept-${stage}-${theme}.png`),
        animations: "disabled",
        fullPage: true,
      });
    }
  };
  await page.mouse.move(0, 0);
  await capture("project");
  await settings.getByRole("button", { name: /^Close / }).click();
  const shield = page.locator(".otk-auto-approve-toggle");
  await expect(shield).toHaveAttribute("aria-pressed", "true");
  const run = async (name: string) => {
    await tool(state, "bash", {
      command: `printf ${name} > ${name}.txt`,
      description: name,
    });
    await state.queue([`${name} complete`]);
    await prompt(page, `Run ${name}`);
  };
  const contents = (name: string) =>
    readFile(join(state.directory, `${name}.txt`), "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const completed = async (session: { nativeID: string }, name: string) => {
    await expect(page.locator("[data-role=assistant] .otk-text").last())
      .toHaveText(`${name} complete`);
    await expect.poll(async () =>
      (await state.native<Record<string, unknown>>("/session/status"))[
        session.nativeID
      ]
    ).toBeUndefined();
  };
  await run("project-approved");
  await completed(root, "project-approved");
  expect(await contents("project-approved")).toBe("project-approved");
  await page.locator('[data-panel-view="activity"]').click();
  const activity = page.locator(".otk-permission-activity");
  await expect(activity).toContainText("project-approved.txt");
  await expect(activity).toContainText("Project auto-accept");
  await page.mouse.move(0, 0);
  await capture("history");
  await run("native-block");
  await completed(root, "native-block");
  expect(await contents("native-block")).toBeNull();
  await run("native-allow");
  await completed(root, "native-allow");
  expect(await contents("native-allow")).toBe("native-allow");
  await expect(activity.locator("[data-activity]")).toHaveCount(1);
  expect(
    traffic.sent.filter(({ frame }) => frame.method === "permission.reply"),
  ).toHaveLength(0);

  await openSession(state, page, other.id);
  await expect(shield).toHaveAttribute("aria-pressed", "true");
  await shield.click();
  await page.getByRole("menuitem", { name: "Always ask" }).click();
  await expect(shield).toHaveAttribute("aria-pressed", "false");
  const ask = async (session: typeof other, name: string) => {
    await run(name);
    const dock = page.locator(".otk-permission-dock");
    await expect(dock).toContainText(`${name}.txt`);
    await expect(page.locator(`[data-crumb="${session.id}"] .otk-status-light`))
      .toHaveAttribute("data-state", "blocked");
    expect(await contents(name)).toBeNull();
    await dock.getByRole("button", { name: "Allow once", exact: true }).click();
    await completed(session, name);
    expect(await contents(name)).toBe(name);
  };
  await ask(other, "session-asks");
  await openSession(state, page, helper.id);
  await expect(shield).toHaveAttribute("aria-pressed", "false");
  // Prompt the helper natively; the composer initially keeps helpers collapsed.
  await tool(state, "bash", {
    command: "printf helper-asks > helper-asks.txt",
    description: "helper-asks",
  });
  await state.queue(["helper-asks complete"]);
  await state.product("session.prompt", {
    sessionID: helper.id,
    parts: [{ kind: "text", text: "Run helper-asks" }],
    mode: "normal",
  });
  await expect(page.locator(".otk-permission-dock")).toContainText(
    "helper-asks.txt",
  );
  await expect(page.locator(`[data-crumb="${helper.id}"] .otk-status-light`))
    .toHaveAttribute("data-state", "blocked");
  expect(await contents("helper-asks")).toBeNull();
  await page.locator(".otk-permission-dock").getByRole("button", {
    name: "Allow once",
    exact: true,
  }).click();
  await completed(helper, "helper-asks");
  expect(await contents("helper-asks")).toBe("helper-asks");
});

// The lease's native registration belongs to this isolated test stack. Use its
// own HTTP endpoint, not product RPC, to model a second native client.
async function nativeProjectRequest<T>(
  state: TestState,
  projectID?: string,
  patch?: {
    name?: string;
    commands?: { start: string };
    icon?: { color: string };
  },
): Promise<T> {
  const info = state.controller.info!;
  const headers = new Headers({ "Content-Type": "application/json" });
  const url = new URL(
    projectID ? `/project/${encodeURIComponent(projectID)}` : "/project",
    info.nativeUrl,
  );
  if (info.version.startsWith("2.")) {
    const registration = JSON.parse(
      await readFile(
        join(info.root, "discovery/opencode/service.json"),
        "utf8",
      ),
    );
    if (registration.url !== info.nativeUrl) {
      throw new Error("Wrong fixture native");
    }
    if (registration.password) {
      headers.set(
        "Authorization",
        `Basic ${
          Buffer.from(`opencode:${registration.password}`).toString("base64")
        }`,
      );
    }
    url.pathname = "/api" + url.pathname;
  } else url.searchParams.set("directory", state.directory);
  const response = await fetch(url, {
    headers,
    method: patch ? "PATCH" : "GET",
    body: patch ? JSON.stringify(patch) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.ok, `Fixture native project request (${response.status})`)
    .toBe(true);
  return await response.json() as T;
}

test("projects.native-settings-follow-external-edits", {
  tag: ["@projects", "@visual"],
}, async ({ isolatedState: state, page, browser }, info) => {
  const traffic = await wire(page);
  const session = await nativeProjectSession(state);
  await openSession(state, page, session.id);
  const { projectID } = await state.product("project.settings", {
    directory: state.directory,
  });
  expect(projectID).not.toBe("global");
  const native = (
    patch: NonNullable<Parameters<typeof nativeProjectRequest>[2]>,
  ) => nativeProjectRequest(state, projectID, patch);
  const current = async () =>
    (await nativeProjectRequest<
      { id: string; name: string; icon?: { color: string } }[]
    >(
      state,
    )).find((project) => project.id === projectID);
  const writes = () =>
    traffic.sent.filter(({ frame }) => frame.method === "project.update");
  const chip = page.locator(".otk-project-chip-trigger");
  await chip.click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const name = page.getByRole("textbox", { name: "Project name", exact: true });
  await expect(name).toBeVisible();
  await native({ name: "Release tools" });
  await expect(chip).toContainText("Release tools");
  await expect(name).toHaveValue("Release tools");
  await native({ commands: { start: "echo ready" } });
  await expect(page.getByRole("textbox", { name: "Worktree startup script" }))
    .toHaveValue("echo ready");

  const capture = async (stage: string) => {
    if (process.env.OTK_CAPTURE_PROJECT_CONFLICT !== "1") return;
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`project-settings-${stage}-${theme}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  };
  await capture("clean");
  await name.fill("Release workspace");
  const conflictNeighbours = [
    name,
    page.getByRole("textbox", { name: "Worktree startup script" }),
    page.getByRole("button", { name: "Save changes", exact: true }),
  ];
  const beforeConflict = await rects(...conflictNeighbours);
  await native({ name: "Release engineering", icon: { color: "blue" } });
  await expect(name).toHaveValue("Release workspace");
  await expect(page.getByRole("button", { name: "Blue color" }))
    .toHaveAttribute("aria-pressed", "true");
  const marker = page.getByText("Changed elsewhere", { exact: true });
  const toast = page.locator('.otk-toast[data-kind="conflict"]');
  const save = page.getByRole("button", { name: "Save changes", exact: true });
  await expect(marker).toBeVisible();
  sameRects(beforeConflict, await rects(...conflictNeighbours));
  await expect(page.getByLabel("Updated project name", { exact: true }))
    .toHaveValue("Release engineering");
  await expect(toast).toHaveCount(1);
  await expect(toast.locator(".otk-toast-title")).toHaveText(
    "Project settings changed elsewhere",
  );
  await expect(save).toBeDisabled();
  expect(writes()).toHaveLength(0);
  expect(await current()).toMatchObject({ name: "Release engineering" });
  await capture("conflict");
  await toast.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(toast).toHaveCount(0);
  await expect(marker).toBeVisible();
  await page.getByRole("button", { name: "Use updated value" }).click();
  await expect(name).toHaveValue("Release engineering");
  await expect(marker).toHaveCount(0);
  expect(writes()).toHaveLength(0);
  await name.fill("Release workspace");
  await native({ name: "Release automation" });
  await expect(toast).toHaveCount(1);
  await page.getByRole("button", { name: "Keep my edit" }).click();
  await expect(marker).toHaveCount(0);
  await expect(name).toHaveValue("Release workspace");
  expect(await current()).toMatchObject({ name: "Release automation" });
  await save.click();
  await expect(chip).toContainText("Release workspace");
  await expect(
    page.locator(`[data-project="${state.directory}"] .otk-sidebar-title-text`),
  ).toHaveText("Release workspace");
  expect(writes()).toHaveLength(1);
  expect(writes()[0].frame.params).toMatchObject({
    patch: { name: "Release workspace" },
  });
  expect(Object.keys((writes()[0].frame.params as { patch: object }).patch))
    .toEqual(["name"]);
  expect(await current()).toMatchObject({
    name: "Release workspace",
    icon: { color: "blue" },
  });

  const other = await (await state.newContext(browser)).newPage();
  await openSession(state, other, session.id);
  const otherRow = other.locator(`[data-project="${state.directory}"]`);
  await otherRow.getByRole("button", { name: /^Project menu for / }).click();
  await other.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rename = other.getByRole("textbox", {
    name: "Rename project",
    exact: true,
  });
  await rename.fill("Release operations");
  await rename.press("Enter");
  await expect(name).toHaveValue("Release operations");
  await expect(save).toBeDisabled();
  await name.fill("Local after reconnect");
  const openSockets = traffic.connections().opened;
  traffic.close();
  await native({ name: "Remote after reconnect" });
  await expect.poll(() => traffic.connections().opened).toBeGreaterThan(
    openSockets,
  );
  await expect(name).toHaveValue("Local after reconnect");
  await expect(page.getByLabel("Updated project name", { exact: true }))
    .toHaveValue("Remote after reconnect");
  await expect(marker).toBeVisible();
  await expect(save).toBeDisabled();
  expect(writes()).toHaveLength(1);
});
