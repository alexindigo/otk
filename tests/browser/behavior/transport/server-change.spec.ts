// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import type { Page, TestInfo, WebSocketRoute } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, throughDuration, wire } from "../../fixtures/wire.ts";
import { expectForwardedPromptHandoff } from "./forwarded-prompt.ts";
import { reloadOutboxProbeIndex } from "./reload-probe.ts";
import { auditUiRules } from "../../pages/ui-rules.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
  settleComposerLayout,
} from "../../pages/notice-geometry.ts";

const tag = ["@transport", "@isolated", "@composer"];
const themes = {
  dark: "otk-dark",
  linen: "otk-light",
  stone: "otk-light-stone",
};
const nextBuild = "next-build";
const serverToast = '[data-note="server/local"]';
const footer = ".otk-server-connections";

test(
  "transport.server-change-toast Reload retains one pending send and a newer draft",
  { tag },
  async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Pending across Reload",
    });
    await openSession(state, page, session.id);
    let reloadMessageID: string | undefined = undefined;
    frames.hold((frame, request) =>
      (frame.t === "content" || frame.t === "session.outbox") &&
        frame.sessionID === session.id ||
      frame.t === "load.chunk" &&
        (frame.data as { kind?: string })?.kind === "message-page" ||
      request?.method === "session.messages" ||
      request?.method === "session.outbox.enqueue" &&
        frame.t === "request.result" ||
      reloadOutboxProbeIndex(frame, request, session.id, reloadMessageID) >= 0
    );
    const answer = "Accepted only once.";
    const text = "Keep this pending submission";
    await state.queue([answer]);
    const prompt = promptBox(page);
    await prompt.fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const pending = page.locator('[data-send-state="pending"]');
    await expect(pending).toBeInViewport();
    const id = (await pending.getAttribute("data-message"))!;
    const key = await pending.getAttribute("data-send-key");
    await expect.poll(async () =>
      JSON.stringify(
        await state.native<unknown>(`/session/${session.id}/message`),
      )
    ).toContain(answer);
    await expect.poll(() =>
      state.product("session.outbox.status", {
        sessionID: session.id,
        messageID: id,
      })
    ).toMatchObject({ state: { phase: "started" } });
    await prompt.fill("Keep this newer draft too");
    frames.held.splice(0);
    reloadMessageID = id;
    let loads = 0;
    page.on("load", () => loads++);
    const loaded = page.waitForEvent("load");
    frames.fault({
      t: "error",
      code: "protocol",
      protocol: 999,
      build: nextBuild,
    });
    await loaded;
    await expectPrompt(prompt, "Keep this newer draft too");
    await expectForwardedPromptHandoff(
      state,
      page,
      frames,
      session.id,
      id,
      text,
      answer,
    );
    await expectPrompt(prompt, "Keep this newer draft too");
    expect(
      new Set(
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        )
          .map(({ frame }) => frame.ref?.key),
      ),
    ).toEqual(new Set([key]));
    expect(loads).toBe(1);
  },
);

async function scenario(page: Page) {
  const state = {
    next: false,
    down: false,
    holdWelcome: false,
    healthUp: false,
    probes: 0,
    holdProbe: undefined as Promise<void> | undefined,
    attempts: 0,
    documents: 0,
  };
  let socket: WebSocketRoute | undefined;
  const welcomes: { build: string; instance: string; protocol: number }[] = [];
  await page.routeWebSocket("**/api/ws", (client) => {
    if (state.down) return client.close();
    socket = client;
    const server = client.connectToServer();
    client.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (state.holdWelcome && frame.t !== "ping") return;
      if (frame.t !== "welcome") return client.send(message);
      welcomes.push({
        build: frame.sidecar.build,
        instance: frame.sidecar.instance,
        protocol: frame.protocol,
      });
      if (state.next) frame.sidecar.build = nextBuild;
      client.send(JSON.stringify(frame));
    });
    client.onClose(() => void server.close());
  });
  await page.route(/\/api\/(session|health)(?:\?|$)/, async (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/health")) {
      state.probes++;
      await state.holdProbe;
      if (state.next && (!state.down || state.healthUp)) {
        const response = await route.fetch();
        if (response.ok()) {
          const actual = await response.json();
          return route.fulfill({
            response,
            json: { ...actual, build: nextBuild },
          });
        }
        return route.fulfill({ response });
      }
      if (state.healthUp) return route.continue();
    }
    if (!state.down) return route.continue();
    if (new URL(route.request().url()).pathname.endsWith("/session")) {
      state.attempts++;
    }
    return route.abort("connectionrefused");
  });
  await page.route("**/*", (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    state.documents++;
    if (state.down) return route.abort("connectionrefused");
    return route.continue();
  });
  return { state, welcomes, disconnect: () => socket!.close() };
}

test("transport.server-change-healthy-without-welcome", { tag }, async ({
  isolatedState,
  page,
}) => {
  const { state, welcomes } = await scenario(page);
  const { id } = await isolatedState.native<{ id: string }>(
    "/session",
    "POST",
    {
      title: "Deploy with a stalled socket",
    },
  );
  await openSession(isolatedState, page, id);
  const prompt = promptBox(page);
  await prompt.fill("Keep this draft when the socket stalls");
  const protocol = welcomes[0].protocol;
  const documents = state.documents;
  // D136 (addendum 6, rule 4): once the check finds the new build healthy,
  // the page upgrades itself, once, with no click and no card.
  await bootstrapNextDocument(page);
  state.next = true;
  state.holdWelcome = true;
  const restart = isolatedState.controller.call("restart", {
    lease: isolatedState.lease.lease,
    target: "sidecar",
  });
  const upgrading = page.waitForRequest(
    (request) =>
      request.resourceType() === "document" &&
      request.frame() === page.mainFrame(),
    { timeout: 15_000 },
  );
  await Promise.all([restart, upgrading]);
  expect(welcomes).toHaveLength(1);
  state.holdWelcome = false;
  await page.waitForLoadState("load");
  await expectPrompt(prompt, "Keep this draft when the socket stalls");
  await expect(
    page.locator(footer).locator('[data-connection-state="connected"]'),
  ).toBeVisible();
  await expect(page.locator(serverToast).locator("[data-check=updated]"))
    .toHaveCount(0);
  expect(welcomes.at(-1)?.protocol).toBe(protocol);
  expect(state.documents).toBe(documents + 1);
});

/** A server that answered once and is then too slow to answer again (2.293).
 * Returns the probes that arrived after its answer and a release. */
async function slowAfterAnswer(page: Page, rewrite?: () => boolean) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const slow = { answered: false, after: 0, release: () => release() };
  await page.route(/\/api\/health(?:\?|$)/, async (route) => {
    if (slow.answered) {
      slow.after++;
      await held;
      return route.abort("timedout").catch(() => {});
    }
    if (!rewrite) return route.fallback();
    let response;
    try {
      response = await route.fetch();
    } catch {
      return route.abort("connectionrefused");
    }
    if (!response.ok()) return route.fulfill({ response });
    slow.answered = rewrite();
    return route.fulfill({
      response,
      json: { ...await response.json(), build: nextBuild },
    });
  });
  return slow;
}

test(
  "transport.server-change-slow-health upgrades once on the server's answer",
  {
    tag,
  },
  async ({ isolatedState, page }) => {
    const { state } = await scenario(page);
    const { id } = await isolatedState.native<{ id: string }>(
      "/session",
      "POST",
      { title: "Upgrade while the server is slow" },
    );
    await openSession(isolatedState, page, id);
    const prompt = promptBox(page);
    await prompt.fill("Keep this draft through a slow restart");
    const documents = state.documents;
    await bootstrapNextDocument(page);
    // The new build answers one health check, then stays too slow to answer.
    const slow = await slowAfterAnswer(page, () => true);
    state.next = true;
    state.holdWelcome = true;
    const restart = isolatedState.controller.call("restart", {
      lease: isolatedState.lease.lease,
      target: "sidecar",
    });
    const upgrading = page.waitForRequest(
      (request) =>
        request.resourceType() === "document" &&
        request.frame() === page.mainFrame(),
      { timeout: 30_000 },
    );
    try {
      await Promise.all([restart, upgrading]);
      expect(slow.answered).toBe(true);
      expect(slow.after, "the upgrade follows the answer, no second probe")
        .toBe(0);
    } finally {
      slow.release();
    }
    state.holdWelcome = false;
    await page.waitForLoadState("load");
    await expectPrompt(prompt, "Keep this draft through a slow restart");
    await expect(
      page.locator(footer).locator('[data-connection-state="connected"]'),
    ).toBeVisible();
    expect(state.documents, "one automatic upgrade").toBe(documents + 1);
  },
);

test("transport.server-change-back Reload navigates without probing again", {
  tag,
}, async ({ isolatedState, page }) => {
  const { state, disconnect } = await scenario(page);
  const session = await isolatedState.native<{ id: string }>(
    "/session",
    "POST",
    { title: "Reload once the server is back" },
  );
  await openSession(isolatedState, page, session.id);
  const prompt = promptBox(page);
  await prompt.fill("Draft kept by the first Reload");
  const documents = state.documents;
  state.down = true;
  await disconnect();
  const toast = page.locator(serverToast);
  await expect(toast).toContainText(/Can't reach OTK/, { timeout: 15_000 });
  state.healthUp = true;
  await expect(toast).toContainText("OTK is back", { timeout: 12_000 });
  await expect(toast).toContainText(/Answered check \d+/);
  // The server answered; from now on it is too slow to answer again.
  const slow = await slowAfterAnswer(page);
  slow.answered = true;
  state.down = false;
  try {
    await Promise.all([
      page.waitForEvent("load"),
      toast.getByRole("button", { name: "Reload", exact: true }).click(),
    ]);
    expect(slow.after, "Reload reads the answer it shows").toBe(0);
  } finally {
    slow.release();
  }
  await expectPrompt(prompt, "Draft kept by the first Reload");
  expect(state.documents).toBe(documents + 1);
});

async function bootstrapNextDocument(page: Page) {
  // Keep the real document response and its loopback address space. Fulfilling
  // a synthetic navigation can make Chromium block the next loopback socket.
  await page.addInitScript((build) => {
    const observer = new MutationObserver(() => {
      const bootstrap = document.querySelector("#otk-bootstrap");
      if (!bootstrap?.textContent) return;
      observer.disconnect();
      bootstrap.textContent = JSON.stringify({
        ...JSON.parse(bootstrap.textContent),
        build,
      });
    });
    observer.observe(document, { subtree: true, childList: true });
  }, nextBuild);
}

async function shot(page: Page, info: TestInfo, state: string, theme: string) {
  const name = `server-${state}-${theme}.png`;
  const path = info.outputPath(name);
  await page.screenshot({ path, fullPage: true, animations: "allow" });
  await info.attach(name, { path, contentType: "image/png" });
}

async function auditToastSpacing(page: Page, info: TestInfo, theme: string) {
  const toast = page.locator(serverToast);
  const reload = toast.getByRole("button", { name: "Reload", exact: true });
  const verify = () =>
    toast.evaluate((surface) => {
      const card = surface.getBoundingClientRect();
      const boxes = [
        ".otk-server-check-head h3",
        ".otk-toast-close svg",
        ".otk-server-check-action .otk-control-label",
      ].map((selector) => {
        const node = surface.querySelector(selector)!;
        if (node instanceof SVGElement) return node.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(node);
        return text.getBoundingClientRect();
      });
      const text = boxes[2];
      const button = surface.querySelector(".otk-server-check-action")!;
      const action = button.getBoundingClientRect();
      const icon = button.querySelector("svg")!.getBoundingClientRect();
      const layout = surface.querySelector(".otk-server-check")!;
      const header = layout.querySelector(".otk-server-check-head")!
        .getBoundingClientRect();
      const drafts = layout.querySelector(".otk-server-check-foot > span")!
        .getBoundingClientRect();
      const close = layout.querySelector(".otk-toast-close")!
        .getBoundingClientRect();
      const start = icon.left - action.left, end = action.right - text.right;
      return {
        outer: Math.min(
          ...boxes.flatMap((
            box,
          ) => [
            box.left - card.left,
            card.right - box.right,
            box.top - card.top,
            card.bottom - box.bottom,
          ]),
        ),
        actionInset: Math.min(start, end),
        asymmetry: Math.abs(start - end),
        token: parseFloat(getComputedStyle(button).paddingInlineStart),
        rowGap: parseFloat(getComputedStyle(layout).rowGap),
        headToAction: action.top - header.bottom,
        draftsAlignment: Math.abs(drafts.left - boxes[0].left),
        actionAlignment: Math.abs(action.right - close.right),
      };
    });
  const check = async () => {
    const gaps = await verify();
    expect(gaps.outer).toBeGreaterThanOrEqual(11);
    expect(gaps.actionInset).toBeGreaterThanOrEqual(gaps.token - 1);
    expect(gaps.asymmetry).toBeLessThanOrEqual(1);
    expect(Math.abs(gaps.headToAction - gaps.rowGap)).toBeLessThanOrEqual(1);
    expect(gaps.draftsAlignment).toBeLessThanOrEqual(1);
    expect(gaps.actionAlignment).toBeLessThanOrEqual(1);
  };
  await check();
  await reload.hover();
  await check();
  await shot(page, info, "updated-hover", theme);
  await page.mouse.move(0, 0);
  await toast.getByRole("button", { name: "Dismiss notification" }).focus();
  await page.keyboard.press("Tab");
  await expect(reload).toBeFocused();
  await check();
  await shot(page, info, "updated-focus", theme);
}

for (const [theme, preference] of Object.entries(themes)) {
  test(
    `transport.server-change-new-build-reload ${theme}`,
    { tag },
    async ({ isolatedState, page }, info) => {
      await isolatedState.product("prefs.set", {
        key: "theme",
        value: preference,
      });
      const { state, welcomes } = await scenario(page);
      const session = await isolatedState.native<{ id: string }>(
        "/session",
        "POST",
        { title: "Deploy keeps work" },
      );
      await openSession(isolatedState, page, session.id);
      const prompt = promptBox(page);
      await prompt.fill("Draft survives the deploy");
      const { instance } = welcomes[0];
      const opened = state.documents;
      state.next = true;
      await isolatedState.controller.call("restart", {
        lease: isolatedState.lease.lease,
        target: "sidecar",
      });
      // Addendum 6 (rule 4): the open page first upgrades itself, once. This
      // document still carries the old build, so the notice below is the
      // one-attempt fallback; the checks run on that settled page.
      await expect.poll(() => state.documents, { timeout: 12_000 }).toBe(
        opened + 1,
      );
      await page.waitForLoadState("load");
      await expectPrompt(prompt, "Draft survives the deploy");
      const toast = page.locator(serverToast);
      await expect(toast).toHaveAttribute("data-variant", "system", {
        timeout: 12_000,
      });
      await expect(toast.locator("[data-check=updated]")).toBeVisible();
      await expect(toast).toContainText("OTK was updated");
      await expect(toast).toContainText("Drafts are kept");
      await expect(toast).not.toContainText(/Reload when|Reload to continue/);
      await expect(
        page.locator(footer).getByRole("button", {
          name: "Reload",
          exact: true,
        }),
      ).toHaveAttribute(
        "aria-description",
        /OTK was updated.*reload this page/,
      );
      await expect(
        page.locator(footer).locator(
          '[data-connection-state="updated"] .otk-connection-dot',
        ),
      ).toBeVisible();
      expect(welcomes.at(-1)?.instance).not.toBe(instance);
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        preference,
      );
      await auditUiRules(page, info, `server-updated-${theme}`);
      await shot(page, info, "updated", theme);
      await expect(toast.locator(".otk-dot-rail")).toHaveCount(0);
      await expect(toast.locator(".otk-connection-dot")).toHaveCount(0);
      await expect(
        toast.locator(".otk-server-check-screen, .otk-server-check-count"),
      ).toHaveCount(0);
      await expect(toast.locator("[data-check=updated] > *")).toHaveCount(2);
      await expect(toast.getByText("This page can't reconnect yet"))
        .toHaveCount(0);
      await expect(toast.getByRole("button", { name: "Reload", exact: true }))
        .toHaveCount(1);
      await auditToastSpacing(page, info, theme);
      const reload = toast.getByRole("button", { name: "Reload", exact: true });
      await expect(reload).toHaveClass(/\botk-primary\b/);
      const documents = state.documents;
      await bootstrapNextDocument(page);
      await Promise.all([page.waitForEvent("load"), reload.click()]);
      expect(state.documents).toBe(documents + 1);
      expect(
        JSON.parse((await page.locator("#otk-bootstrap").textContent())!).build,
      ).toBe(nextBuild);
      await expectPrompt(prompt, "Draft survives the deploy");
      await expect(page.locator('[data-connection-state="connected"]').first())
        .toBeVisible();
      await expect(page.locator('[data-note^="server/"]')).toHaveCount(0);
    },
  );

  test(
    `transport.server-change-same-build-restart ${theme}`,
    { tag },
    async ({ isolatedState, page }, info) => {
      await isolatedState.product("prefs.set", {
        key: "theme",
        value: preference,
      });
      const { state, welcomes } = await scenario(page);
      const session = await isolatedState.native<{ id: string }>(
        "/session",
        "POST",
        { title: "Server restarted" },
      );
      await openSession(isolatedState, page, session.id);
      const first = welcomes[0];
      const documents = state.documents;
      await isolatedState.controller.call("restart", {
        lease: isolatedState.lease.lease,
        target: "sidecar",
      });
      const toast = page.locator(serverToast);
      await expect.poll(() => welcomes.at(-1)?.instance, { timeout: 20_000 })
        .not.toBe(first.instance);
      expect(welcomes.at(-1)?.build).toBe(first.build);
      expect(welcomes.at(-1)?.instance).not.toBe(first.instance);
      await expect(toast).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("OTK was updated");
      await shot(page, info, "restarted", theme);
      await expect(toast).toHaveCount(0);
      expect(state.documents).toBe(documents);
    },
  );

  for (const [viewport, width] of [["wide", 1280], ["narrow", 600]] as const) {
    test(
      `transport.server-change-unreachable-single-toast ${theme}${
        viewport === "wide" ? "" : " narrow"
      }`,
      { tag },
      async ({ isolatedState, page }, info) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width, height: 800 });
        await isolatedState.product("prefs.set", {
          key: "theme",
          value: preference,
        });
        const { state, disconnect, welcomes } = await scenario(page);
        const session = await isolatedState.native<{ id: string }>(
          "/session",
          "POST",
          { title: "Retry keeps work" },
        );
        await openSession(isolatedState, page, session.id, {
          leftCollapsed: viewport === "narrow",
          rightCollapsed: viewport === "narrow",
        });
        await expect(page.locator("[data-left-collapsed]").first())
          .toHaveAttribute(
            "data-left-collapsed",
            String(viewport === "narrow"),
          );
        const prompt = promptBox(page);
        await prompt.fill("Draft stays while offline");
        await page.evaluate(() => document.body.dataset.mark = "same-page");
        const documents = state.documents;
        const server = page.locator(footer);
        const settings = page.locator(".otk-inbox-footer .otk-settings-entry");
        const lamp = server.locator(".otk-connection-light");
        const name = server.locator(".otk-server-label");
        const beforeLamp = await lamp.boundingBox();
        const beforeName = viewport === "wide"
          ? await name.boundingBox()
          : null;
        if (viewport === "narrow") await expect(name).toHaveCount(0);
        const beforeSettings = await settings.boundingBox();
        await settleComposerLayout(page);
        const before = await noticeGeometry(page, [
          ".otk-inbox-footer",
          ".otk-project-tabs",
          ".otk-messages",
          ".otk-composer",
        ]);
        state.down = true;
        await disconnect();
        const toast = page.locator(serverToast);
        await expect(lamp).toHaveAttribute(
          "data-connection-state",
          "reconnecting",
        );
        await expectNoticeGeometry(page, before);
        await throughDuration(
          8000,
          async () => expect(await toast.count()).toBe(0),
        );
        await expect(toast).toHaveCount(1);
        await expect(toast).toContainText("Can't reach OTK");
        await expect(toast).toHaveAttribute("data-variant", "system");
        await expect(toast).toContainText(/Next check in \d+\s*s/);
        await expect(toast).toContainText(/Checked (?:\d+ times|once)/);
        await toast.evaluate((el) => el.dataset.mark = "same-toast");
        const attempts = state.attempts;
        await expect.poll(() => state.attempts, { timeout: 25_000 })
          .toBeGreaterThanOrEqual(attempts + 2);
        await expect(toast).toHaveCount(1);
        await expect(toast).toHaveAttribute("data-mark", "same-toast");
        const icon = server.getByRole("button", {
          name: "Check now",
          exact: true,
        });
        await expect(icon).toHaveAttribute(
          "aria-description",
          /Can't reach OTK.*check now/,
        );
        expect(await settings.boundingBox()).toEqual(beforeSettings);
        if (viewport === "wide") {
          expect(await lamp.boundingBox()).toEqual(beforeLamp);
          expect(await name.boundingBox()).toEqual(beforeName);
        } else {
          await expect(lamp).toHaveCount(0);
          const box = (await icon.boundingBox())!;
          expect(
            Math.abs(
              box.x + box.width / 2 - beforeLamp!.x - beforeLamp!.width / 2,
            ),
          ).toBeLessThanOrEqual(1);
          expect(
            Math.abs(
              box.y + box.height / 2 - beforeLamp!.y - beforeLamp!.height / 2,
            ),
          ).toBeLessThanOrEqual(1);
        }
        await expect(toast).toContainText(
          /Next check in (?:[4-9]|10)\s*s/,
        );
        const geometry = () => toast.boundingBox();
        const initial = await geometry();
        const charge = toast.locator(".otk-dot-rail-charge");
        const panel = toast.locator(".otk-server-check-screen");
        const rail = panel.locator('.otk-dot-rail[data-variant="check"]');
        await expect(panel).toBeVisible();
        expect(
          await rail.evaluate((el) => {
            const style = getComputedStyle(el);
            return style.maskSize.split(" ").at(-1) === style.height &&
              style.maskRepeat === "space no-repeat";
          }),
        ).toBe(true);
        await expect.poll(() =>
          charge.evaluate((el) => el.getAnimations().length)
        ).toBe(1);
        await shot(page, info, `${viewport}-unreachable`, theme);
        const probes = state.probes;
        let release!: () => void;
        state.holdProbe = new Promise<void>((resolve) => release = resolve);
        const probe = page.waitForRequest("**/api/health", { timeout: 1500 });
        await toast.getByRole("button", { name: "Check now", exact: true })
          .click();
        await probe;
        const pending = toast.getByRole("status").filter({
          hasText: /Checking \(attempt \d+\)/,
        });
        await expect(pending).toBeVisible();
        await expect(pending).toBeFocused();
        await expect(
          toast.getByRole("button", { name: "Check now", exact: true }),
        ).toHaveCount(0);
        await page.keyboard.press("Enter");
        expect(await geometry()).toEqual(initial);
        const comet = toast.locator(".otk-dot-rail-light");
        await expect.poll(() =>
          comet.evaluate((el) =>
            el.getAnimations().some((animation) =>
              animation.playState === "running"
            )
          )
        ).toBe(true);
        await shot(page, info, `${viewport}-checking`, theme);
        await expect(panel).toBeVisible();
        await expect(panel.locator(".otk-server-check-readout")).toHaveCount(0);
        if (theme === "stone" && viewport === "narrow") {
          await page.emulateMedia({ reducedMotion: "reduce" });
          expect(
            await toast.evaluate((el) =>
              el.getAnimations({ subtree: true }).length
            ),
          ).toBe(0);
          await page.emulateMedia({ reducedMotion: "no-preference" });
          await page.evaluate(() =>
            document.documentElement.setAttribute("data-otk-animations-off", "")
          );
          expect(
            await toast.evaluate((el) =>
              el.getAnimations({ subtree: true }).length
            ),
          ).toBe(0);
          await page.evaluate(() =>
            document.documentElement.removeAttribute("data-otk-animations-off")
          );
        }
        expect(state.probes).toBe(probes + 1);
        state.holdProbe = undefined;
        release();
        await expect(toast).toContainText(/Next check in \d+\s*s/);
        await expect(
          toast.getByRole("button", { name: "Check now", exact: true }),
        ).toBeFocused();
        await expectPrompt(prompt, "Draft stays while offline");
        expect(state.documents).toBe(documents);
        // Restore HTTP health only. A socket welcome must not be necessary to
        // signal that the document is reachable again.
        state.healthUp = true;
        await expect(toast).toContainText("OTK is back", { timeout: 12_000 });
        await expect(toast).not.toContainText(
          /Reachable again|Connection restored/,
        );
        await expect(toast).toContainText(/Answered check \d+/);
        await expect(panel).toBeVisible();
        await expect(rail).toHaveAttribute("data-state", "found");
        expect(
          await rail.evaluate((el) => {
            const probe = document.createElement("span");
            probe.style.color = "var(--connection-light-connected)";
            el.append(probe);
            const green = getComputedStyle(probe).color;
            probe.remove();
            return getComputedStyle(el).backgroundColor === green &&
              el.getAnimations({ subtree: true }).length === 0;
          }),
        ).toBe(true);
        await expect(toast).toHaveAttribute("data-mark", "same-toast");
        await expect(toast.getByRole("button", { name: "Reload", exact: true }))
          .toHaveClass(/\botk-primary\b/);
        await expect(toast.locator("[data-connection-state=reachable]"))
          .toHaveAccessibleName(/Server reachable.*reconnecting/);
        await expect(server.locator("[data-connection-state=reachable]"))
          .toBeVisible();
        await expect(server.locator("[data-connection-state=connected]"))
          .toHaveCount(0);
        expect(welcomes).toHaveLength(1);
        const ready = server.getByRole("button", {
          name: "Reload",
          exact: true,
        });
        await expect(ready).toHaveAttribute(
          "aria-description",
          /OTK is back.*reload this page/,
        );
        await expect(page.locator(".otk-connection-status")).toHaveCount(0);
        expect(await geometry()).toEqual(initial);
        await expect(page.locator("body")).toHaveAttribute(
          "data-mark",
          "same-page",
        );
        await expectPrompt(prompt, "Draft stays while offline");
        expect(state.documents).toBe(documents);
        await shot(page, info, `${viewport}-back`, theme);
        state.down = false;
        if (viewport === "narrow") {
          await Promise.all([
            page.waitForEvent("load"),
            toast.getByRole("button", { name: "Reload", exact: true }).click(),
          ]);
          await expectPrompt(prompt, "Draft stays while offline");
          expect(state.documents).toBe(documents + 1);
          return;
        }
        // D136 (addendum 6, rule 4): the new build upgrades the page by
        // itself, once, keeping the draft.
        await bootstrapNextDocument(page);
        state.next = true;
        // The production backoff can already have reached its 30-second cap.
        await expect.poll(() => state.documents, { timeout: 35_000 }).toBe(
          documents + 1,
        );
        await page.waitForLoadState("load");
        await expectPrompt(prompt, "Draft stays while offline");
        await expect(
          server.locator("[data-connection-state=connected]"),
        ).toBeVisible();
        expect(state.documents).toBe(documents + 1);
      },
    );
  }
}

test(
  "transport.server-change-dismissal stops the outage health probe",
  { tag },
  async ({ isolatedState, page }) => {
    const { state, disconnect } = await scenario(page);
    const session = await isolatedState.native<{ id: string }>(
      "/session",
      "POST",
      { title: "Dismissed outage" },
    );
    await openSession(isolatedState, page, session.id);
    state.down = true;
    await disconnect();
    const toast = page.locator(serverToast);
    await expect(toast).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => state.probes).toBeGreaterThan(0);
    await expect(toast).toContainText(/Next check in \d+\s*s/);
    await toast.getByRole("button", { name: "Dismiss notification" }).click();
    const probes = state.probes;
    state.healthUp = true;
    await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    await throughDuration(2500, async () => {
      expect(state.probes).toBe(probes);
      expect(await toast.count()).toBe(0);
    });
  },
);
