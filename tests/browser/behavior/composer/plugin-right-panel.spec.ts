// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSummary } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test.use({ profile: "composer-selection" });

const service = `
export function activate(ctx) {
  async function load(input) {
    return (await ctx.data.project(input.projectKey).get("tickets"))?.value ?? [];
  }
  async function add(input) {
    const data = ctx.data.project(input.projectKey);
    const old = await data.get("tickets");
    const values = [...(old?.value ?? []), input.title];
    await data.set("tickets", values, { expectedRevision: old?.revision ?? 0 });
    return values;
  }
  function fail() { throw new Error("Ticket action rejected"); }
  ctx.panel.handle("load", load);
  ctx.panel.handle("add", add);
  ctx.panel.handle("fail", fail);
}`;
const client = `
import { label } from "./helper.js";
export function mountPanel(root, ctx) {
  const counts = globalThis.panelMounts ??= { mounts: 0, registered: 0, returned: 0, aborted: 0 };
  counts.mounts++;
  const body = document.createElement("div");
  body.className = "panel-board";
  body.innerHTML = '<p data-testid="panel-label"></p><input aria-label="Ticket title"><button>Add ticket</button><button>Open file</button><button>Fail action</button><output data-testid="panel-tickets"></output><output data-testid="panel-context"></output><output data-testid="panel-error"></output>';
  root.append(body);
  body.querySelector("p").textContent = label;
  const context = body.querySelector('[data-testid="panel-context"]');
  const tickets = body.querySelector('[data-testid="panel-tickets"]');
  const error = body.querySelector('[data-testid="panel-error"]');
  function showContext() { context.textContent = JSON.stringify({ session: ctx.session(), project: ctx.project() }); }
  async function refresh() {
    const project = ctx.project();
    if (project) tickets.textContent = JSON.stringify(await ctx.call("load", { projectKey: project.projectKey }));
  }
  function run(action) {
    return action().catch((cause) => { if (!ctx.signal.aborted) error.textContent = cause.message; });
  }
  const buttons = body.querySelectorAll("button");
  buttons[0].onclick = () => run(async () => {
    await ctx.call("add", { projectKey: ctx.project().projectKey, title: body.querySelector("input").value });
  });
  buttons[1].onclick = () => run(() => ctx.openFile("panel-note.txt", 2));
  buttons[2].onclick = () => run(() => ctx.call("fail"));
  ctx.onDataChanged(() => run(refresh));
  ctx.onSessionChange(showContext);
  ctx.onProjectChange(() => { showContext(); run(refresh); });
  ctx.signal.addEventListener("abort", () => { counts.aborted++; }, { once: true });
  ctx.onDispose(() => { counts.registered++; });
  showContext();
  run(refresh);
  return () => { counts.returned++; body.remove(); };
}`;

test(
  "composer.plugin-right-panel-approved-runtime-live-data-persistence-and-disposal",
  {
    tag: ["@composer", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    test.setTimeout(180_000);
    const statePath = state.controller.info!.statePath;
    expect(statePath).toBeTruthy();
    const directory = join(statePath!, "plugins", "ticket-board");
    await mkdir(directory, { recursive: true });
    for (
      const [name, content] of Object.entries({
        "manifest.json": JSON.stringify({
          manifestVersion: 1,
          id: "ticket-board",
          name: "Ticket Board",
          version: "1",
          runtime: { server: "service.js", client: "client.js" },
          ui: {
            panels: [{
              id: "board",
              title: "Tickets",
              description: "Project tickets",
              icon: "ticket.svg",
              styles: "panel.css",
            }],
          },
        }),
        "service.js": service,
        "client.js": client,
        "helper.js": 'export const label = "Live project tickets";',
        "ticket.svg":
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14H1z"/></svg>',
        "panel.css":
          '.panel-board p { color: rgb(11, 22, 33); } h2 { font-size: 41px; } .panel-board { border-color: var(--otk-fg); background-image: url("./ticket.svg"); background-repeat: no-repeat; background-size: 1px 1px; }',
      })
    ) await writeFile(join(directory, name), content);
    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: { "panel-note.txt": "first line\nPanel file opened\nlast line" },
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Ticket panel session",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const tab = page.getByRole("tab", { name: "Tickets", exact: true });
    await expect(tab).toHaveCount(0);
    await page.locator(".otk-settings-entry").click();
    const plugins = page.getByRole("region", { name: "Plugins", exact: true });
    const checkbox = plugins.getByRole("checkbox", {
      name: "Ticket Board",
      exact: true,
    });
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await expect(plugins).toContainText("Status: ready.");
    await page.locator(".otk-settings .otk-view-header button").click();
    await expect(tab).toBeVisible();
    await expect(tab.locator(".otk-plugin-panel-icon")).toHaveCSS(
      "mask-image",
      /data:image\/svg\+xml;base64/,
    );
    await tab.click();
    const panel = page.getByRole("tabpanel", { name: "Tickets", exact: true });
    await expect(panel.getByTestId("panel-label")).toHaveText(
      "Live project tickets",
    );
    await expect(panel.getByTestId("panel-label")).toHaveCSS(
      "color",
      "rgb(11, 22, 33)",
    );
    await expect(panel.locator(".panel-board")).toHaveCSS(
      "background-image",
      /\/api\/plugins\/user\/ticket-board\/[a-f0-9]{64}\/ticket\.svg/,
    );
    await expect(panel.locator(":scope > h2")).not.toHaveCSS(
      "font-size",
      "41px",
    );
    await expect(panel.getByTestId("panel-context")).toContainText(id);
    await expect(panel.getByTestId("panel-context")).toContainText(
      state.directory,
    );
    await expect(panel.getByTestId("panel-tickets")).toHaveText("[]");
    await panel.getByRole("textbox", { name: "Ticket title" }).fill("Ticket ?");
    await panel.getByRole("textbox", { name: "Ticket title" }).press("?");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await panel.getByRole("textbox", { name: "Ticket title" }).fill(
      "First ticket",
    );
    await panel.getByRole("button", { name: "Add ticket", exact: true })
      .click();
    // The client deliberately does not reread after Add: only onDataChanged refreshes this output.
    await expect(panel.getByTestId("panel-tickets")).toHaveText(
      '["First ticket"]',
    );
    await state.product("plugins.panel.call", {
      source: "user",
      pluginId: "ticket-board",
      method: "add",
      params: { projectKey: state.directory, title: "External ticket" },
    });
    await expect(panel.getByTestId("panel-tickets")).toHaveText(
      '["First ticket","External ticket"]',
    );
    await panel.getByRole("button", { name: "Fail action", exact: true })
      .click();
    await expect(panel.getByTestId("panel-error")).toHaveText(
      "Ticket action rejected",
    );
    await panel.getByRole("button", { name: "Open file", exact: true }).click();
    const preview = page.getByRole("dialog");
    await expect(preview).toContainText("Panel file opened");
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
    // Unrelated status publications must not recreate the cached panel definition.
    const counts = () =>
      page.evaluate(() =>
        (globalThis as unknown as { panelMounts: Record<string, number> })
          .panelMounts
      );
    expect((await counts()).mounts).toBe(1);
    await state.product("plugins.setEnabled", {
      source: "builtin",
      pluginId: "session-babysitter",
      enabled: false,
    });
    await expect(panel.getByRole("textbox", { name: "Ticket title" }))
      .toHaveValue("First ticket");
    expect((await counts()).mounts).toBe(1);
    const other = await state.native<{ id: string }>("/session", "POST", {
      title: "Another panel session",
    });
    await page.goto(`${state.url}/#/local/${other.id}`);
    await expect(panel.getByTestId("panel-context")).toContainText(other.id);
    expect((await counts()).mounts).toBe(1);
    await page.getByRole("button", {
      name: "Collapse right panel",
      exact: true,
    }).click();
    await expect(panel).toHaveCount(0);
    expect(await counts()).toEqual({
      mounts: 1,
      registered: 1,
      returned: 1,
      aborted: 1,
    });
    await expect(
      page.getByRole("complementary", { name: "Right panel rail" }).getByRole(
        "tab",
        { name: "Tickets", exact: true },
      ),
    ).toBeVisible();
    await tab.click();
    await expect(panel.getByTestId("panel-tickets")).toHaveText(
      '["First ticket","External ticket"]',
    );
    expect((await counts()).mounts).toBe(2);
    frames.hold((frame, request) =>
      frame.t === "plugins.snapshot" ||
      frame.t === "request.result" && request?.method === "plugins.list"
    );
    await page.reload();
    await expect(page.getByText("Loading panel...", { exact: true }))
      .toBeVisible();
    await expect(page.getByRole("tab", { name: "Sessions", exact: true })).not
      .toHaveAttribute("aria-selected", "true");
    const loadingCatalog =
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "plugins.list"
      ).at(-1)!.frame;
    frames.fault({
      t: "request.rejected",
      ref: loadingCatalog.ref,
      error: {
        code: "request.rejected",
        retry: "new-intent",
        diagnosticID: "panel-catalog-failure",
      },
    });
    await expect(
      page.getByText("Plugins could not be loaded.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("tab", { name: "Sessions", exact: true })).not
      .toHaveAttribute("aria-selected", "true");
    await page.locator(".otk-panel-body").getByRole("button", {
      name: "Retry",
      exact: true,
    }).click();
    await expect(page.getByText("Loading panel...", { exact: true }))
      .toBeVisible();
    frames.release();
    await expect(panel.getByTestId("panel-label")).toBeVisible();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const catalog = await state.product("plugins.list", {});
    const plugin = catalog.plugins.find((plugin: PluginSummary) =>
      plugin.pluginId === "ticket-board"
    )!;
    const assetUrl =
      `${state.url}/api/plugins/user/ticket-board/${plugin.digest}/client.js`;
    const asset = await page.request.get(assetUrl);
    expect(asset.status()).toBe(200);
    expect(asset.headers()["cache-control"]).toBe(
      "private, max-age=31536000, immutable",
    );
    await state.product("plugins.setEnabled", {
      source: "user",
      pluginId: "ticket-board",
      enabled: false,
    });
    await expect(tab).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Sessions", exact: true }))
      .toHaveAttribute("aria-selected", "true");
    expect(await counts()).toEqual({
      mounts: 1,
      registered: 1,
      returned: 1,
      aborted: 1,
    });
    expect((await page.request.get(assetUrl)).status()).toBe(404);
  },
);
