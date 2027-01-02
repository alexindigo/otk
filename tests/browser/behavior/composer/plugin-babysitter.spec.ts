// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { Message, ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { newSessionInTask, seedSessionTask } from "../../pages/crumbs.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test.use({ profile: "composer-selection" });

const baby = (page: Page) =>
  page.locator(".otk-prompt-context").getByRole("button", {
    name: "Babysit session",
    exact: true,
  });

function composerIconGeometry(group: HTMLElement): string[] {
  const slots = Array.from(
    group.querySelectorAll<HTMLElement>(".otk-composer-icon-slot"),
  );
  const shield = group.querySelector<HTMLElement>(".otk-auto-approve-toggle")!
    .getBoundingClientRect();
  const icons = slots.flatMap((slot) =>
    Array.from(slot.querySelectorAll<SVGElement>("svg.otk-chrome-icon"))
  );
  const errors: string[] = [];
  for (const [index, slot] of slots.entries()) {
    const box = slot.getBoundingClientRect();
    if (
      box.width < shield.width || box.height !== shield.height
    ) {
      errors.push(
        "icon slot must fit its content at the shared control height",
      );
    }
    if (slot.querySelectorAll("svg.otk-chrome-icon").length !== 1) {
      errors.push("icon slot must contain exactly one chrome icon");
    }
    for (const child of Array.from(slot.querySelectorAll("*"))) {
      if (
        child.closest(".otk-popover-panel, [hidden]") ||
        !child.getClientRects().length
      ) continue;
      const bounds = child.getBoundingClientRect();
      if (
        bounds.left < box.left || bounds.right > box.right ||
        bounds.top < box.top || bounds.bottom > box.bottom
      ) errors.push(`icon slot ${index} has overflowing ${child.tagName}`);
    }
    const adjacent = slots[index + 1]?.getBoundingClientRect();
    if (
      adjacent && box.left < adjacent.right && adjacent.left < box.right &&
      box.top < adjacent.bottom && adjacent.top < box.bottom
    ) errors.push("adjacent icon slots overlap");
  }
  for (const icon of icons) {
    const box = icon.getBoundingClientRect();
    const slot = icon.closest(".otk-composer-icon-slot")!
      .getBoundingClientRect();
    if (
      Math.abs(box.width - 16) > 0.5 ||
      Math.abs(box.height - 16) > 0.5
    ) errors.push("chrome icon dimensions differ from the shared 16x16 size");
    if (
      Math.abs(
        box.top + box.height / 2 - (slot.top + slot.height / 2),
      ) > 0.5
    ) errors.push("chrome icon vertical centerlines differ");
    for (const other of icons) {
      const peer = other.getBoundingClientRect();
      if (
        box.top < peer.bottom && peer.top < box.bottom &&
        Math.abs(box.top + box.height / 2 - (peer.top + peer.height / 2)) >
          0.5
      ) errors.push("chrome icons on the same row have different centerlines");
    }
  }
  if (group.querySelector("button.otk-plugin-control span svg")) {
    errors.push("plugin icon has an intermediate span wrapper");
  }
  return errors;
}

/**
 * Replay production wire shapes for the optional container indicator and
 * additional declarative controls. No DOM injection or Docker daemon is involved;
 * the real built-in and normal server still own the first control.
 */
async function geometryRoster(page: Page, owner: boolean, controls: number) {
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((bytes) => {
      const frame = parseWsTestFrame<ServerFrame>(bytes);
      if (owner && frame.t === "welcome" && frame.roster) {
        frame.roster.instances = [
          ...frame.roster.instances.map((instance) => ({
            ...instance,
            kind: "container",
            container: { status: "running" as const },
          })),
          {
            id: "geometry-host",
            kind: "host",
            version: "geometry",
            label: "Geometry host",
            status: "connected",
            capabilities: [],
          },
        ];
      }
      if (owner && frame.t === "index.snapshot") {
        frame.entries = frame.entries.map((entry) => ({
          ...entry,
          ownerKind: "container-default",
        }));
      }
      if (owner && frame.t === "index.patch") {
        frame.ops = frame.ops.map((op) =>
          op.op === "upsert"
            ? { ...op, entry: { ...op.entry, ownerKind: "container-default" } }
            : op
        );
      }
      if (controls !== 1 && frame.t === "plugins.snapshot") {
        frame.plugins = frame.plugins.map((plugin) =>
          plugin.controls.length
            ? {
              ...plugin,
              controls: Array.from({ length: controls }, (_, index) => ({
                ...plugin.controls[0],
                id: index ? `geometry-${index}` : plugin.controls[0].id,
                label: index
                  ? `Geometry control ${index}`
                  : plugin.controls[0].label,
              })),
            }
            : plugin
        );
      }
      if (
        controls !== 1 && frame.t === "plugins.controls" && frame.controls[0]
      ) {
        frame.controls = Array.from({ length: controls }, (_, index) => ({
          ...frame.controls[0],
          controlId: index ? `geometry-${index}` : frame.controls[0].controlId,
        }));
      }
      socket.send(JSON.stringify(frame));
    });
  });
}

for (
  const [owner, controls] of [[false, 0], [false, 1], [true, 1], [true, 2], [
    true,
    4,
  ]] as const
) {
  test(`composer.babysitter-geometry-owner-${owner}-controls-${controls}`, {
    tag: ["@composer", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 600, height: 800 });
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Babysitter narrow footer",
    });
    await geometryRoster(page, owner, controls);
    await openSession(state, page, id, {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    if (controls) await expect(baby(page)).toBeVisible();
    else await expect(baby(page)).toHaveCount(0);
    await page.locator(".otk-model-picker > button").click();
    await page.locator(
      `.otk-model-picker [data-picker-key='["selected","chosen"]'] .otk-picker-option`,
    ).click();
    await expect(page.getByRole("button", { name: /^Variant:/ })).toBeVisible();
    await promptBox(page).fill("Geometry clickability proof");
    const context = page.locator(".otk-prompt-context");
    await expect(context.locator(".otk-owner-indicator")).toHaveCount(
      owner ? 1 : 0,
    );
    await expect(context.locator(".otk-plugin-control")).toHaveCount(controls);
    await expect(context.locator(".otk-composer-icon-slot")).toHaveCount(
      1 + Number(owner) + controls,
    );
    await expect(
      context.locator("button.otk-plugin-control > svg.otk-chrome-icon"),
    )
      .toHaveCount(controls);
    await expect.poll(() => context.evaluate(composerIconGeometry)).toEqual(
      [],
    );
    await expect(context.getByRole("button", { name: /More/ })).toHaveCount(0);
    await expect.poll(() =>
      context.evaluate((group, controlCount) => {
        const composer = group.closest(".otk-composer")!;
        const bounds = composer.getBoundingClientRect();
        const baby = group.querySelector<HTMLElement>(
          ".otk-composer-plugin-slot",
        )!;
        const owner = group.querySelector<HTMLElement>(".otk-owner-indicator");
        const send = composer.querySelector<HTMLElement>(
          '[aria-label="Send"]',
        )!;
        const errors: string[] = [];
        if (owner) {
          if (
            owner.closest(".otk-composer-icon-slot")!.nextElementSibling !==
              baby
          ) errors.push("DOM adjacency");
          if (
            baby.getBoundingClientRect().top <
              owner.getBoundingClientRect().bottom &&
            baby.getBoundingClientRect().left <
              owner.getBoundingClientRect().right
          ) {
            errors.push("horizontal adjacency");
          }
        }
        const controls = [
          ...Array.from(group.querySelectorAll<HTMLElement>(
            "button, .otk-owner-indicator",
          )),
          send,
        ].filter((node) => !node.closest(".otk-popover-panel, [hidden]"));
        const settingsCenters = new Set(
          controls.filter((node) => node !== send).map((node) => {
            const box = node.getBoundingClientRect();
            return Math.round(box.top + box.height / 2);
          }),
        );
        if (controlCount <= 1 && settingsCenters.size !== 1) {
          errors.push("unwanted settings row wrap");
        }
        if (controlCount === 4 && settingsCenters.size < 2) {
          errors.push("four controls did not wrap");
        }
        for (const control of controls) {
          const box = control.getBoundingClientRect();
          const label = control.getAttribute("aria-label") ?? control.className;
          if (
            box.width <= 0 || box.left < 0 || box.right > innerWidth ||
            box.left < bounds.left || box.right > bounds.right
          ) errors.push(`${label}: viewport/composer clipping`);
          for (
            let parent = control.parentElement;
            parent && parent !== composer;
            parent = parent.parentElement
          ) {
            if (
              ["clip", "hidden"].includes(getComputedStyle(parent).overflowX)
            ) {
              const clip = parent.getBoundingClientRect();
              if (box.left < clip.left || box.right > clip.right) {
                errors.push(`${label}: ancestor clipping`);
              }
            }
          }
          const hit = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          if (hit && !control.contains(hit)) errors.push(`${label}: covered`);
          for (const other of controls) {
            if (
              other === control || control.contains(other) ||
              other.contains(control)
            ) continue;
            const b = other.getBoundingClientRect();
            if (
              box.left < b.right && b.left < box.right && box.top < b.bottom &&
              b.top < box.bottom
            ) {
              errors.push(`${label}: overlaps another control`);
            }
          }
        }
        return errors;
      }, controls)
    ).toEqual([]);
    for (
      const control of await context.locator(
        "button:visible, .otk-owner-indicator",
      ).all()
    ) {
      await control.click({ trial: true });
    }
    await page.getByRole("button", { name: "Send", exact: true }).click({
      trial: true,
    });
  });
}

test("composer.babysitter-toggle-is-instant-durable-and-settings-owned", {
  tag: ["@composer", "@menus", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000); // Native setup, two reloads and plugin settings.
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Babysitter toggle",
  });
  const frames = await wire(page);
  await openSession(state, page, id);
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");
  await expect(baby(page)).toHaveAttribute("data-plugin-status", "ready");
  frames.hold((frame, request) =>
    frame.t === "plugins.controls" ||
    frame.t === "request.result" && request?.method === "plugins.control.set"
  );
  try {
    await baby(page).click();
    await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
    await expect(baby(page)).toHaveClass(/\bis-unsettled\b/);
    await expect(baby(page)).toHaveAttribute("aria-busy", "true");
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
  } finally {
    frames.release();
  }
  await expect(baby(page)).not.toHaveClass(/\bis-unsettled\b/);
  await expect(baby(page)).toHaveAttribute("aria-busy", "false");
  await page.reload();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
  await baby(page).click();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");
  await expect(baby(page)).not.toHaveClass(/\bis-unsettled\b/);
  await page.reload();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");

  await page.locator(".otk-settings-entry").click();
  const plugins = page.getByRole("region", { name: "Plugins", exact: true });
  await expect(plugins).toContainText("Built-in");
  const enabled = plugins.getByRole("checkbox", {
    name: "Session Babysitter",
    exact: true,
  });
  await expect(enabled).toBeChecked();
  await enabled.uncheck();
  await expect(enabled).not.toBeChecked();
  await expect(plugins).toContainText("Disabled.");
  await page.locator(".otk-settings .otk-view-header button").click();
  await expect(baby(page)).toHaveCount(0);
  await page.locator(".otk-settings-entry").click();
  await enabled.check();
  await expect(plugins).toContainText("Status: ready.");
  await page.locator(".otk-settings .otk-view-header button").click();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");
});

test("composer.babysitter-is-hidden-on-children-and-unsaved-drafts", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Babysitter root",
  });
  const child = await state.native<{ id: string }>("/session", "POST", {
    title: "Babysitter helper",
    parentID: id,
  });
  await openSession(state, page, child.id);
  await expect(baby(page)).toHaveCount(0);
  await openSession(state, page, id);
  await expect(baby(page)).toBeVisible();
  await seedSessionTask(state, id, "Babysitter draft task");
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await expect(promptBox(page)).toBeVisible();
  await expect(baby(page)).toHaveCount(0);
});

test(
  "composer.babysitter-degraded-control-keeps-the-saved-choice-and-explains-status",
  {
    tag: ["@composer", "@attention", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Babysitter degraded status",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    await baby(page).click();
    await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
    await expect(baby(page)).not.toHaveClass(/\bis-unsettled\b/);
    const current = frames.received.filter((frame) =>
      frame.t === "plugins.controls" && frame.sessionID === id
    ).at(-1) as Extract<ServerFrame, { t: "plugins.controls" }>;
    expect(current.controls).toHaveLength(1);
    frames.fault({
      ...current,
      sessionID: id,
      controls: current.controls.map((control) => ({
        ...control,
        status: "degraded",
      })),
    });
    await expect(baby(page)).toHaveAttribute("data-plugin-status", "degraded");
    await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
    await expect(baby(page).locator(".otk-button-badge"))
      .toBeVisible();
    await expect(baby(page)).toHaveClass(/\botk-button-has-badge\b/);
    await expect(baby(page).locator(":scope > svg.otk-chrome-icon"))
      .toHaveCount(1);
    await expect(baby(page).locator(".otk-button-badge"))
      .toHaveAttribute("aria-hidden", "true");
    await baby(page).hover();
    await expect(page.getByRole("tooltip")).toContainText(
      "Plugin degraded; saved setting is on. Automation is unavailable until it is ready.",
    );
  },
);

test("composer.babysitter-same-session-choice-is-isolated-between-sidecars", {
  tag: ["@composer", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Babysitter sidecar isolation",
  });
  const sibling = await state.controller.call<{ url: string }>("auxiliary", {
    lease: state.lease.lease,
    kind: "history-sibling",
  });
  await openSession(state, page, id);
  await baby(page).click();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
  await expect(baby(page)).not.toHaveClass(/\bis-unsettled\b/);
  await page.locator(".otk-settings-entry").click();
  await page.locator("input[name=url]").fill(sibling.url);
  await page.locator("input[name=label]").fill("Sibling server");
  await page.locator(".otk-settings-content > .otk-form button[type=submit]")
    .click();
  await expect(
    page.locator(".otk-sidecar-card [data-connection]").getByRole("img", {
      name: /^Connected\..*: connected; agent service connected$/,
    }),
  ).toHaveCount(2);
  const remoteID = await page.evaluate((url) => {
    const servers: { id: string; baseUrl: string }[] = JSON.parse(
      localStorage.getItem("otk.sidecars")!,
    );
    return servers.find((server) => server.baseUrl === url)?.id;
  }, sibling.url);
  expect(remoteID).toBeTruthy();
  await page.goto(`${state.url}/#/${remoteID}/${id}`);
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  await expect(baby(page)).toHaveAttribute("aria-pressed", "false");
  await page.goto(`${state.url}/#/local/${id}`);
  await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
});

test.describe("non-settlement harness", () => {
  test.use({ profile: "contract-composer-none" });
  test("composer.babysitter-is-hidden-without-settlement-support", {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const { sessionID } = await state.observe<{ sessionID: string }>();
    await page.goto(`${state.url}/#/local/${sessionID}`);
    await expect(promptBox(page)).toBeAttached();
    await expect(baby(page)).toHaveCount(0);
  });
});

test(
  "composer.babysitter-live-ping-is-attributed-durable-not-recalled-and-alternates",
  {
    tag: ["@composer", "@attention", "@messages", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    test.setTimeout(120_000); // Native setup, multiple turns and two reloads.
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Babysitter live transcript",
    });
    async function pingMessages() {
      const all: Message[] = [];
      let before: string | undefined;
      do {
        const messages = await state.product("session.messages", {
          sessionID: id,
          before,
        });
        if (!("items" in messages)) return [];
        all.unshift(
          ...messages.items.filter((message) =>
            message.role === "user" && typeof message.origin === "object" &&
            message.origin?.kind === "plugin" &&
            message.origin.pluginId === "session-babysitter"
          ),
        );
        before = messages.older ?? undefined;
      } while (before);
      return all;
    }
    const frames = await wire(page);
    async function settledEntity() {
      const key = `session:${id}`;
      await expect.poll(() =>
        (frames.received as ServerFrame[]).flatMap((frame) =>
          frame.t === "inbox.entities" && frame.entities?.[key]
            ? [frame.entities[key]]
            : []
        ).at(-1)?.evidence?.settlement?.live
      ).toBe(true);
    }
    await openSession(state, page, id);
    await state.queue(["Initial selection established."]);
    await prompt(page, "Establish my session selection");
    await settledNativeReply(state, id, "Initial selection established.");
    await settledEntity();
    await expect(baby(page)).toHaveAttribute("data-plugin-status", "ready");
    await baby(page).click();
    await expect(baby(page)).toHaveAttribute("aria-pressed", "true");
    await expect(baby(page)).not.toHaveClass(/\bis-unsettled\b/);
    const ping = page.locator('[data-message][data-role="user"]').filter({
      hasText:
        "Are you sure it's time to stop? Should we be working on something instead of completely stopping?",
    });
    await expect(ping).toHaveCount(0); // On while already idle never sends.
    await state.queue(["The requested work is finished."]);
    const held = await state.queue(
      ["The babysitter follow-up is finished."],
      "held",
    );
    try {
      await prompt(page, "Finish the requested work");
      await expect(ping).toHaveCount(1);
      await expect(ping.locator(".otk-user-bubble")).toBeVisible();
      await expect(ping.getByText("Session Babysitter", { exact: true }))
        .toBeVisible();
      await page.reload();
      await expect(ping).toHaveCount(1);
      await expect(ping.locator(".otk-user-bubble")).toBeVisible();
      await expect(ping.getByText("Session Babysitter", { exact: true }))
        .toBeVisible();
    } finally {
      await state.release(held.gate);
    }
    await settledNativeReply(
      state,
      id,
      "The babysitter follow-up is finished.",
    );
    await settledEntity();
    await expect(
      page.getByText("The babysitter follow-up is finished.", { exact: true }),
    ).toBeVisible();
    await expect(ping).toHaveCount(1); // The immediate next orange dot is quiet.
    await expect.poll(() =>
      frames.received.filter((frame) =>
        frame.t === "session.outbox" && frame.sessionID === id
      ).at(-1)?.items
    ).toEqual([]);
    await expect(ping.locator(".otk-user-bubble")).toBeVisible();
    await expect(ping.getByText("Session Babysitter", { exact: true }))
      .toBeVisible();
    await page.reload();
    await expect(ping).toHaveCount(1);
    await expect(ping.locator(".otk-user-bubble")).toBeVisible();
    await expect(ping.getByText("Session Babysitter", { exact: true }))
      .toBeVisible();
    await promptBox(page).press("ArrowUp");
    await expectPrompt(page, "Finish the requested work");
    await promptBox(page).fill("");
    await state.queue(["The subsequent user turn is finished."]);
    const second = await state.queue([
      "The second babysitter reply is finished.",
    ], "held");
    try {
      await prompt(page, "Finish another requested turn");
      await expect.poll(async () => (await pingMessages()).length).toBe(2);
      const secondID = (await pingMessages()).at(-1)!.id;
      await expect(
        page.locator(`[data-message="${secondID}"]`).getByText(
          "Session Babysitter",
          { exact: true },
        ),
      )
        .toBeVisible();
    } finally {
      await state.release(second.gate);
    }
    await settledNativeReply(
      state,
      id,
      "The second babysitter reply is finished.",
    );
    await expect.poll(async () => (await pingMessages()).length).toBe(2);
  },
);
