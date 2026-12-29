// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type {
  ContainerTerminalStatus,
  ServerFrame,
  TerminalInfo,
} from "@otk/protocol";
import { expect, test } from "../../fixtures/evidence.ts";
import { patchHarnessCapabilities } from "../../fixtures/harness-roster.ts";
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { type Frame, openSession } from "../../fixtures/wire.ts";
import {
  cleanup,
  observe,
  open,
  tabs,
  viewport,
} from "../../pages/terminal.ts";

const frame = (page: Page) => page.locator('section[aria-label="Terminal"]');
const dialog = (page: Page) => page.locator('dialog[data-dialog="terminal"]');
const composer = (page: Page) => page.locator(".otk-prompt-actions");
const dock = (page: Page) => page.locator(".otk-composer-surface");
const closeShell = (page: Page) =>
  frame(page).locator(".otk-tabs-item").first().getByRole("button", {
    name: /^Close /,
  }).click();

for (const held of ["submission", "receipt"] as const) {
  test(`terminal.dock-chrome.reload-held-create-${held}`, {
    tag: "@terminal",
  }, async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: `Terminal create reload (${held})`,
    });
    let original: { key: string; window: string } | undefined;
    let restarting = false;
    let capture!: () => void;
    const captured = new Promise<void>((resolve) => capture = resolve);
    const creates: string[] = [];
    const resumes: string[] = [];
    await page.routeWebSocket("**/api/ws", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const request = parseWsTestFrame(message);
        if (request.t === "request" && request.method === "terminal.create") {
          creates.push(request.ref.key);
          if (!original) {
            original = request.ref;
            if (held === "submission") {
              capture();
              return;
            }
          }
        } else if (request.t === "request.resume" && restarting) {
          for (const { ref } of request.items) {
            if (ref.key === original?.key) resumes.push(ref.window);
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        const result = parseWsTestFrame<ServerFrame>(message);
        if (
          !restarting && held === "receipt" && result.t === "request.result" &&
          result.ref.key === original?.key && result.outcome.ok
        ) {
          capture();
          return;
        }
        socket.send(message);
      });
    });
    const openDock = () =>
      page.getByRole("button", { name: "Open terminal", exact: true }).click();
    try {
      await openSession(state, page, session.id);
      await openDock();
      await captured;
      await expect(page.getByRole("tab", { name: "Opening terminal" }))
        .toHaveAttribute("aria-busy", "true");
      const before = await state.product("terminal.list", {
        sessionID: session.id,
      });
      expect(before).toHaveLength(held === "receipt" ? 1 : 0);
      restarting = true;
      await page.reload();
      await openDock();
      await expect(tabs(page)).toHaveCount(1);
      await expect(viewport(page)).toBeVisible();
      const after = await state.product("terminal.list", {
        sessionID: session.id,
      });
      expect(after).toHaveLength(1);
      if (held === "receipt") expect(after[0].id).toBe(before[0].id);
      expect(resumes).toEqual([original!.window]);
      expect(creates).toEqual(
        held === "receipt" ? [original!.key] : [original!.key, original!.key],
      );

      // A second reload after confirmation is a normal list read, not replay.
      await page.reload();
      await openDock();
      await expect(tabs(page)).toHaveCount(1);
      expect(resumes).toEqual([original!.window]);
      expect(await state.product("terminal.list", { sessionID: session.id }))
        .toHaveLength(1);
    } finally {
      await cleanup(state, session.id);
    }
  });
}

async function chrome(page: Page, count: number, expanded: boolean) {
  const terminal = frame(page);
  const button = (name: string) =>
    terminal.getByRole("button", { name, exact: true });
  await expect(tabs(page)).toHaveCount(count);
  await expect(terminal).toBeVisible();
  await expect(button(expanded ? "Collapse terminal" : "Expand terminal"))
    .toBeVisible();
  await expect(button("Hide terminal")).toBeVisible();
  await expect(button("New terminal")).toHaveCount(1);
  const header = terminal.locator(".otk-surface-title");
  await expect(
    header.getByRole("button", { name: "New terminal", exact: true }),
  )
    .toHaveCount(count ? 1 : 0);
  for (
    const name of [
      expanded ? "Collapse terminal" : "Expand terminal",
      "Hide terminal",
    ]
  ) {
    await expect(header.getByRole("button", { name, exact: true }))
      .toBeVisible();
  }
  await expect(terminal.getByRole("heading", { name: "Terminal", exact: true }))
    .toHaveCount(expanded ? 0 : 1);
  if (expanded) {
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("heading", { name: "Terminal" }))
      .toBeVisible();
    await expect(dialog(page).getByRole("button", { name: "Close Terminal" }))
      .toBeVisible();
    await expect(dock(page)).toHaveAttribute("hidden", "");
  } else {
    await expect(dialog(page)).toHaveCount(0);
    await expect(dock(page)).toBeVisible();
    await expect(dock(page)).not.toHaveAttribute("hidden", "");
    await expect(composer(page).getByRole("button", { name: "Hide terminal" }))
      .toBeVisible();
    await expect(composer(page).getByRole("button", { name: "Open terminal" }))
      .toHaveCount(0);
  }
  const empty = terminal.getByText("No terminals in this session", {
    exact: true,
  });
  if (count) await expect(empty).toHaveCount(0);
  else {
    await expect(empty).toBeVisible();
    await expect(
      terminal.locator(".otk-surface-body").getByRole("button", {
        name: "New terminal",
        exact: true,
      }),
    ).toHaveText("New terminal");
  }
}

for (const mode of ["docked", "expanded"] as const) {
  test(`terminal.dock-chrome.${mode}-2-1-0-1`, {
    tag: "@terminal",
  }, async ({ state, page }) => {
    const wire = observe(page);
    const id = await open(state, page, `Terminal ${mode} chrome`);
    try {
      const expanded = mode === "expanded";
      const terminal = frame(page);
      const expand = terminal.getByRole("button", { name: "Expand terminal" });
      const collapse = terminal.getByRole("button", {
        name: "Collapse terminal",
      });
      if (expanded) await expand.click();
      await chrome(page, 1, expanded);
      await expect(
        terminal.getByRole("button", { name: "New terminal in container" }),
      ).toHaveCount(0);
      await terminal.getByRole("button", { name: "New terminal", exact: true })
        .click();
      await chrome(page, 2, expanded);
      await expect(tabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
      await expect.poll(() => wire.attaches).toBe(2);
      await expect(viewport(page)).toHaveAttribute("aria-label", /\$\s*$/);
      const selected = await terminal.locator(
        '.otk-tabs-panel[data-active="true"] .otk-terminal-mount',
      ).getAttribute("data-terminal");
      expect(selected).toBeTruthy();
      await closeShell(page);
      await chrome(page, 1, expanded);
      await expect(tabs(page).first()).toHaveAttribute("aria-selected", "true");
      await expect(terminal.locator(
        '.otk-tabs-panel[data-active="true"] .otk-terminal-mount',
      )).toHaveAttribute("data-terminal", selected!);
      await closeShell(page);
      await chrome(page, 0, expanded);
      await expect(expanded ? collapse : expand).toBeFocused();
      if (expanded) {
        await collapse.click();
        await chrome(page, 0, false);
        await expand.click();
        await chrome(page, 0, true);
      }
      const create = terminal.locator(".otk-surface-body").getByRole("button", {
        name: "New terminal",
        exact: true,
      });
      await create.focus();
      await page.keyboard.press("Enter");
      await chrome(page, 1, expanded);
      await expect(terminal.getByRole("button", {
        name: "New terminal",
        exact: true,
      })).toBeFocused();
      await expect(viewport(page)).toHaveAttribute("aria-label", /\$\s*$/);
      expect(wire.sockets).toBe(1);
      expect(wire.attaches).toBe(3);
    } finally {
      await cleanup(state, id);
    }
  });
}

test(
  "terminal.dock-chrome.container-target",
  { tag: "@terminal" },
  async ({ state, page }, info) => {
    let publishStatus: ((next: ContainerTerminalStatus) => void) | undefined;
    let createKey: string | undefined;
    let containerID: string | undefined;
    let status: ContainerTerminalStatus = {
      available: false,
      reason: "The session's container is not running.",
    };
    await page.routeWebSocket("**/api/ws", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = parseWsTestFrame(message);
        if (
          frame.t === "request" && frame.method === "terminal.create" &&
          frame.params.target === "container"
        ) {
          createKey = frame.ref.key;
          delete frame.params.target;
          server.send(JSON.stringify(frame));
        } else server.send(message);
      });
      server.onMessage((message) => {
        const frame = parseWsTestFrame<ServerFrame>(message);
        if (frame.t === "welcome" || frame.t === "harness") {
          const publish = () =>
            socket.send(JSON.stringify(
              patchHarnessCapabilities(frame, ({ capabilities }) => ({
                capabilities: capabilities.includes("containerTerminal")
                  ? capabilities
                  : [...capabilities, "containerTerminal"],
                containerTerminal: status,
              })),
            ));
          if (frame.t === "harness") {
            publishStatus = (next) => {
              status = next;
              publish();
            };
          }
          return publish();
        }
        if (frame.t === "request.result" && frame.outcome.ok) {
          const value = frame.outcome.result;
          if (createKey && frame.ref.key === createKey) {
            const terminal = value as TerminalInfo;
            containerID = terminal.id;
            terminal.target = "container";
          } else if (Array.isArray(value)) {
            for (const entry of value) {
              if (entry?.id === containerID) entry.target = "container";
            }
          }
        }
        socket.send(JSON.stringify(frame));
      });
    });
    const id = await open(state, page, "Container terminal");
    try {
      const terminal = frame(page);
      const control = terminal.getByRole("button", {
        name: "New terminal in container",
        exact: true,
      });
      await expect(control).toBeVisible();
      await expect(control).toBeDisabled();
      await expect.poll(() => Boolean(publishStatus)).toBe(true);
      publishStatus!({ available: true });
      await expect(control).toBeEnabled();
      await control.click();
      // D98/D112: the optimistic tab can paint before the receipt. Check
      // that the confirmed tab is enabled and carries the container marker.
      await expect.poll(() => containerID).toBeTruthy();
      await expect(tabs(page)).toHaveCount(2);
      await expect(tabs(page).nth(1)).toBeEnabled();
      await expect(tabs(page).nth(1).locator("svg")).toBeVisible();
      for (
        const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]
      ) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.screenshot({
          path: info.outputPath(`container-terminal-${name}.png`),
          fullPage: true,
        });
      }
    } finally {
      await cleanup(state, id);
    }
  },
);

test("terminal.dock-chrome.zero-hide-and-reopen", {
  tag: "@terminal",
}, async ({ state, page }) => {
  const id = await open(state, page, "Terminal hide at zero");
  try {
    await closeShell(page);
    await chrome(page, 0, false);
    await frame(page).getByRole("button", { name: "Hide terminal" }).click();
    await expect(frame(page)).toHaveCount(0);
    await composer(page).getByRole("button", { name: "Open terminal" }).click();
    await chrome(page, 1, false);
    await expect(viewport(page)).toHaveAttribute("aria-label", /\$\s*$/);
  } finally {
    await cleanup(state, id);
  }
});

test("terminal.dock-chrome.zero-error-keeps-chrome", {
  tag: "@terminal",
}, async ({ state, page }) => {
  let rejectCreate = false;
  let failCreate: (() => void) | undefined;
  await page.routeWebSocket("**/api/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const request = parseWsTestFrame<Frame>(message);
      if (
        !rejectCreate || request.t !== "request" ||
        request.method !== "terminal.create"
      ) return server.send(message);
      failCreate = () =>
        socket.send(JSON.stringify({
          t: "request.rejected",
          ref: request.ref,
          error: {
            code: "terminal-unavailable",
            retry: "none",
            diagnosticID: "terminal-chrome-fixture-unavailable",
            facts: { reason: "Terminal host is unavailable" },
          },
        }));
    });
  });
  const id = await open(state, page, "Terminal create error at zero");
  try {
    await closeShell(page);
    await expect(tabs(page)).toHaveCount(0);
    rejectCreate = true;
    const terminal = frame(page);
    const create = terminal.locator(".otk-surface-body").getByRole("button", {
      name: "New terminal",
      exact: true,
    });
    await create.click();
    await expect(create).toHaveAttribute("aria-busy", "true");
    await expect(create).toBeFocused();
    await expect(terminal.getByRole("status")).toHaveText(
      "Opening terminal...",
    );
    await expect.poll(() => !!failCreate).toBe(true);
    failCreate!();
    await expect(create).toHaveAttribute("aria-busy", "false");
    await expect(create).toBeFocused();
    await expectOtkNotice(page, {
      title: "Creating terminal failed",
      reason: "Terminal host is unavailable",
      kind: "error",
      lifetime: "sticky",
    });
    await expect(terminal.getByRole("alert")).toHaveCount(0);
    await chrome(page, 0, false);
  } finally {
    await cleanup(state, id);
  }
});

test("terminal.dock-chrome.replace-expanded-with-commands", {
  tag: "@terminal",
}, async ({ state, page }) => {
  const wire = observe(page);
  const id = await open(state, page, "Replace expanded terminal");
  try {
    await viewport(page).click({ position: { x: 8, y: 8 } });
    await page.keyboard.type("clear; printf 'kept-%s\\n\\n\\n' replacement");
    await page.keyboard.press("Enter");
    await expect(viewport(page)).toHaveAttribute(
      "aria-label",
      /kept-replacement/,
    );
    const expand = frame(page).getByRole("button", { name: "Expand terminal" });
    await expand.click();
    const expanded = dialog(page);
    await expect(expanded.getByRole("textbox", { name: "Terminal input" }))
      .toBeFocused();
    await expanded.getByRole("button", { name: "Close Terminal" }).focus();
    await page.keyboard.press("Control+k");

    const commands = page.getByRole("dialog", {
      name: "Commands",
      exact: true,
    });
    await expect(commands.getByRole("textbox", { name: "Find a command" }))
      .toBeFocused();
    await expect(dock(page)).toBeVisible();
    await expect(dock(page)).not.toHaveAttribute("hidden", "");
    // The composer is visually present, but inert until the modal closes.
    await expect(
      composer(page).getByRole("button", {
        name: "Hide terminal",
        includeHidden: true,
      }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(commands).toHaveCount(0);
    await chrome(page, 1, false);
    await expect(expand).toBeFocused();
    await expect(viewport(page)).toHaveAttribute(
      "aria-label",
      /kept-replacement/,
    );
    expect(wire.sockets).toBe(1);
    expect(wire.attaches).toBe(1);
  } finally {
    await cleanup(state, id);
  }
});

test("terminal.dock-chrome.dialog-close-command-collapses", {
  tag: "@terminal",
}, async ({ state, page }) => {
  const wire = observe(page);
  const id = await open(
    state,
    page,
    "Close expanded terminal programmatically",
  );
  try {
    const mount = frame(page).locator(".otk-terminal-mount");
    const terminal = await mount.getAttribute("data-terminal");
    expect(terminal).toBeTruthy();
    await frame(page).getByRole("button", { name: "Expand terminal" }).click();
    await chrome(page, 1, true);
    // Close the native dialog directly, bypassing the X and Escape dismissal.
    await dialog(page).evaluate((node: HTMLDialogElement) => node.close());
    await chrome(page, 1, false);
    await expect(mount).toHaveAttribute("data-terminal", terminal!);
    expect(wire.sockets).toBe(1);
    expect(wire.attaches).toBe(1);
  } finally {
    await cleanup(state, id);
  }
});
