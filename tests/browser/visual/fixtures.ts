// SPDX-License-Identifier: LGPL-3.0-only
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  expect,
  type Locator,
  type Page,
  test as base,
} from "@playwright/test";
import type { ClientFrame, ServerFrame } from "@otk/protocol";
import { finishState, TestState } from "../fixtures/test-state.ts";
import { Controller } from "../fixtures/protocol.ts";
import type { TestLease } from "../../support/fixture-control.ts";
import { parseWsTestFrame } from "../../support/ws-frame.ts";
import { registry, visualRun } from "./artifacts.ts";
import type { Rect, Regions } from "./regions.ts";

export async function measureButtonRegions(
  page: Page,
  registered: Regions,
  bounds: Record<string, Rect>,
) {
  for (const [key, locate] of Object.entries(buttonRegions)) {
    const region = registered[key];
    if (!region) continue;
    const control = locate(page);
    await expect(control).toHaveCount(1);
    const box = await control.boundingBox();
    if (!box) throw new Error(`Missing bounds for ${key}`);
    const left = Math.floor(box.x), top = Math.floor(box.y);
    expect(region).toEqual([[
      left,
      top,
      Math.ceil(box.x + box.width) - left,
      Math.ceil(box.y + box.height) - top,
    ]]);
    bounds[key] = [box.x, box.y, box.width, box.height];
  }
}

const buttonRegions: Record<string, (page: Page) => Locator> = {
  "composer-submit": (page) =>
    page.locator(".otk-composer-submit [data-primary-action]:visible"),
  "composer-terminal": (page) =>
    page.locator(".otk-composer-terminal-slot").getByRole("button", {
      name: /^(Open|Hide) terminal$/,
    }),
  "save-templates": (page) =>
    page.getByRole("button", { name: "Save templates", exact: true }),
  "reload-cta": (page) =>
    page.locator(".otk-toast").getByRole("button", {
      name: "Reload",
      exact: true,
    }),
  "request-cta": (page) =>
    page.locator("[data-primary-action]:not(.otk-composer-submit *):visible"),
};

export function surfaceRegion(id: string): boolean {
  return !Object.hasOwn(buttonRegions, id);
}

function renderer(chromium: string) {
  const os = Object.fromEntries(
    readFileSync("/etc/os-release", "utf8").split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line)).map((line) =>
        line.replaceAll('"', "").split(/=(.*)/s)
      ),
  );
  const fonts = Object.keys(registry.renderer).filter((k) =>
    k.startsWith("fonts-") || k === "libfreetype6"
  );
  const packages = execFileSync("dpkg-query", [
    "-W",
    "-f=${Version}\n",
    ...fonts,
  ], { encoding: "utf8" }).trim().split("\n");
  // dpkg-query emits matches in package-name order.
  return {
    chromium,
    platform: process.platform,
    arch: process.arch,
    os: `${os.ID}:${os.VERSION_ID}`,
    ...Object.fromEntries(fonts.sort().map((name, i) => [name, packages[i]])),
  };
}

export async function settle(page: Page) {
  await page.mouse.move(0, 0);
  const missing = await page.evaluate(async () => {
    const faces = [
      ["IBM Plex Sans", 400],
      ["IBM Plex Sans", 500],
      ["IBM Plex Sans", 600],
      ["IBM Plex Mono", 400],
      ["IBM Plex Mono", 600],
    ];
    const absent = [];
    for (const [face, weight] of faces) {
      const loaded = await document.fonts.load(
        `${weight} 14px "${face}"`,
        "Studio Approval 0123",
      );
      if (!loaded.length || loaded.some((font) => font.status !== "loaded")) {
        absent.push(`${face}/${weight}`);
      }
    }
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    return absent;
  });
  expect(missing, "bundled font fallback").toEqual([]);
}

export function hiddenRequest(page: Page, kind: "permission" | "question") {
  // P2 / D109: remove the legacy reopen name after P2 lands.
  const show = page.getByRole("region", {
    name: `Pending ${kind}`,
    exact: true,
  }).getByRole("button", { name: "Show", exact: true });
  return show.or(page.getByRole("button", {
    name: `Pending ${kind}: reopen`,
    exact: true,
  }));
}

export async function hideRequest(
  dock: Locator,
  reopen: Locator,
  kind: "permission" | "question",
) {
  // P2 / D109: remove the legacy local-dismiss name and path after P2 lands.
  const hide = dock.getByRole("button", { name: "Hide", exact: true });
  const legacy = dock.getByRole("button", {
    name: "Dismiss locally",
    exact: true,
  });
  await expect(hide.or(legacy)).toBeVisible();
  const expanded = await hide.isVisible();
  if (expanded && kind === "question") {
    await expect(dock.getByRole("button", { name: "Dismiss", exact: true }))
      .toBeVisible();
  }
  await (expanded ? hide : legacy).click();
  if (expanded) await expect(hide).toBeHidden();
  else await expect(dock).toBeHidden();
  await expect(reopen).toBeVisible();
}

export function viewConversation(page: Page) {
  const saves: { sessionID: string; complete: boolean }[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/api/ws")) return;
    const requests = new Map<string, (typeof saves)[number]>();
    socket.on("framesent", ({ payload }) => {
      const frame = parseWsTestFrame<ClientFrame>(payload);
      if (frame.t !== "request" || frame.method !== "sessions.seen") return;
      const { sessionID } = frame.params as { sessionID: string };
      const save = { sessionID, complete: false };
      saves.push(save);
      requests.set(frame.ref.id, save);
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = parseWsTestFrame<ServerFrame>(payload);
      if (frame.t !== "request.result") return;
      const save = requests.get(frame.ref.id);
      if (save) save.complete = frame.outcome.ok;
    });
  });
  return async (sessionID: string, navigate: () => Promise<unknown>) => {
    const from = saves.length;
    await navigate();
    // A ready transcript can precede even the start of the viewed save. Its
    // pending feedback dims the primary icon without changing Send admission.
    await expect.poll(
      () =>
        saves.slice(from).reverse().find((save) => save.sessionID === sessionID)
          ?.complete,
      { message: `Viewed save completed for ${sessionID}` },
    ).toBe(true);
  };
}

type VisualWorker = {
  desktop: boolean;
  run: Awaited<ReturnType<typeof visualRun>>;
};

export const test = base.extend<{
  controller: Controller;
  state: TestState;
  completion: boolean;
  cta: boolean;
  projectSettings: boolean;
}, VisualWorker>({
  desktop: [false, { scope: "worker", option: true }],
  completion: [false, { option: true }],
  cta: [false, { option: true }],
  projectSettings: [false, { option: true }],
  // Each frame starts with a fresh app, database and harness. Reusing only
  // Chromium makes the ordinary baseline comparison catch missing scene seeds.
  controller: async (
    { desktop, completion, cta, projectSettings },
    use,
    info,
  ) => {
    const controller = await new Controller(
      `visual-${info.title}`,
      info.project.metadata.nativeVersion,
    ).start(
      projectSettings
        ? "project-settings"
        : cta
        ? "contract-visual-cta"
        : completion
        ? "contract-visual-completion"
        : desktop
        ? "contract-visual-desktop"
        : "contract-visual-canon",
    );
    try {
      await use(controller);
    } finally {
      await controller.stop();
    }
  },
  run: [async ({ browser }, use) => {
    await use(await visualRun(renderer(browser.version())));
  }, { scope: "worker" }],
  state: async ({ controller }, use, info) => {
    const lease = await controller.call<TestLease>("beginTest", {
      identity: info.testId,
    });
    const state = new TestState(controller, lease);
    try {
      await use(state);
    } finally {
      await finishState(state, info);
    }
  },
});
