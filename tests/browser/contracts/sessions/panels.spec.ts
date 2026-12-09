// SPDX-License-Identifier: LGPL-3.0-only
import type { ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { expectCollapsedRightRail } from "../../pages/right-rail.ts";
import { controlledRegion, disclosureArrows } from "../disclosure-contract.ts";

test.use({ profile: "contract-sessions-panel" });
for (const kind of ["rail", "tab"] as const) {
  test(`sessions.panel-${kind}-survives-unconfirmed-save`, {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    await openSession(state, page, "tstv1-otk", {
      leftCollapsed: false,
      rightCollapsed: kind === "rail",
    });
    const panel = page.locator(".otk-right-panel");
    const sessions = page.getByRole("tab", { name: "Sessions", exact: true });
    const field = kind === "rail" ? "rightCollapsed" : "rightView";
    const first = kind === "rail" ? false : "external-view";
    const last = kind === "rail" ? true : "sessions";
    let beforeReload = true;
    frames.hold((frame, request) =>
      beforeReload && (frame.t === "prefs" || (
        frame.t === "request.result" && request?.method === "layout.patch" &&
        request.params?.[field] === first
      ))
    );
    if (kind === "rail") {
      await page.getByRole("button", { name: "Open right panel", exact: true })
        .click();
      await expect(panel).toBeVisible();
    } else {
      await page.getByRole("tab", { name: "External view", exact: true })
        .click();
      await expect(page.locator("[data-external-view]")).toBeVisible();
    }
    await expect.poll(() =>
      frames.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    if (kind === "rail") await page.locator(".otk-panel-collapse").click();
    else await sessions.click();
    const assertChoice = async () => {
      if (kind === "rail") await expectCollapsedRightRail(page);
      else await expect(sessions).toHaveAttribute("aria-selected", "true");
    };
    await assertChoice();
    const sentLast = () =>
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "layout.patch" &&
        frame.params?.[field] === last
      ).length;
    expect(sentLast()).toBe(0);
    expect((await state.product("prefs.get", {})).shellLayout[field]).toBe(
      first,
    );
    beforeReload = false;
    await page.reload();
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toHaveAttribute("aria-busy", "false");
    await assertChoice();
    await expect.poll(sentLast).toBe(1);
    await expect.poll(async () =>
      (await state.product("prefs.get", {})).shellLayout[field]
    ).toBe(last);
  });
}

for (const competing of [false, true]) {
  test(
    competing
      ? "sessions.panel-replay-yields-to-a-newer-tab"
      : "sessions.panel-dispatched-choice-replays-once-with-revision",
    {
      tag: ["@sessions", "@contracts", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const attempts: Frame[] = [];
      let afterReload = false;
      let release: (() => void) | undefined;
      const result: Frame[] = [];
      await page.routeWebSocket("**/ws", (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as Frame;
          if (
            frame.t === "request" && frame.method === "layout.patch" &&
            frame.params?.rightCollapsed === true
          ) {
            attempts.push(frame);
            if (afterReload) release = () => server.send(message);
            return;
          }
          server.send(message);
        });
        server.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as Frame;
          if (
            frame.t === "request.result" &&
            frame.ref?.key === attempts[0]?.ref?.key
          ) {
            result.push(frame);
          }
          socket.send(message);
        });
      });
      await openSession(state, page, "tstv1-otk");
      await page.locator(".otk-panel-collapse").click();
      await expectCollapsedRightRail(page);
      await expect.poll(() => attempts.length).toBe(1);
      afterReload = true;
      await page.reload();
      await expect.poll(() => attempts.length).toBe(2);
      await expectCollapsedRightRail(page);
      expect(attempts[1].params?.expectedLayout).toEqual(
        attempts[0].params?.expectedLayout,
      );
      expect(attempts[1].params?.expectedLayout).toEqual({
        epoch: expect.any(String),
        order: expect.any(Number),
      });
      expect(attempts[1].ref?.key).toBe(attempts[0].ref?.key);

      if (competing) {
        const other = await page.context().newPage();
        try {
          await other.goto(page.url());
          await expect(other.locator(".otk-right-panel")).toBeVisible();
          await other.locator(".otk-panel-collapse").click();
          await expect.poll(async () =>
            (await state.product("prefs.get", {})).shellLayout.rightCollapsed
          ).toBe(true);
          await other.getByRole("button", {
            name: "Open right panel",
            exact: true,
          }).click();
          await expect.poll(async () =>
            (await state.product("prefs.get", {})).shellLayout.rightCollapsed
          ).toBe(false);
          release!();
          await expect.poll(() => result.length).toBe(1);
          expect(result[0].outcome).toMatchObject({
            ok: false,
            error: { code: "layout.superseded" },
          });
          await expect(page.locator(".otk-right-panel")).toBeVisible();
          await expect(other.locator(".otk-right-panel")).toBeVisible();
          await expect(page.getByRole("button", { name: "Retry", exact: true }))
            .toHaveCount(0);
        } finally {
          await other.close();
        }
      } else {
        release!();
        await expect.poll(() => result.length).toBe(1);
        expect(result[0].outcome).toMatchObject({ ok: true });
        await expectCollapsedRightRail(page);
      }
      expect(attempts).toHaveLength(2);
    },
  );
}

function prefsFrame(frame: Frame) {
  return frame.t === "prefs"
    ? frame as unknown as Extract<ServerFrame, { t: "prefs" }>
    : undefined;
}

type PanelRestartObservation = {
  selections: (string | null)[];
  panelStayedMounted: boolean;
  originalViewUnmounted: boolean;
  noticedFailure: boolean;
};
type PanelRestartWindow = Window & { panelRestart?: PanelRestartObservation };

test.describe(() => {
  test.use({ profile: "transport-restart" });
  for (const competing of [false, true]) registerPanelRestartCase(competing);
});

function registerPanelRestartCase(competing: boolean) {
  test(
    competing
      ? "sessions.panel-restart-adopts-another-tabs-new-epoch-save"
      : "sessions.panel-restart-rebases-unchanged-saved-choice-without-blink",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Panel restart",
      });
      // The restart profile joins completed native replies before serving.
      const prompt = "Keep the Timeline open across restart";
      await state.queue(["Timeline seed reply"]);
      await state.native(`/session/${session.id}/message`, "POST", {
        agent: "build",
        model: { providerID: "fake", modelID: "scripted" },
        parts: [{ type: "text", text: prompt }],
      });
      await state.product("tasks.create", {
        name: "Panel restart task",
        directory: state.directory,
        sessions: [session.id],
      });

      let gateReplacement = false;
      let releaseRebased: (() => void) | undefined;
      const attempts: Frame[] = [];
      const railSaves: Frame[] = [];
      const received: Frame[] = [];
      const held: { frame: Frame; deliver(): void }[] = [];
      await page.routeWebSocket("**/ws", (socket) => {
        const server = socket.connectToServer();
        let gated = false;
        let browserClosed = false;
        socket.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as Frame;
          if (
            frame.t === "request" && frame.method === "layout.patch" &&
            frame.params?.rightView !== undefined
          ) {
            attempts.push(frame);
            // Never forward the old attempt. Hold the fresh save as well until
            // the original page has visibly processed the new preference frame.
            if (attempts.length === 2 && !competing) {
              releaseRebased = () => server.send(message);
            }
            return;
          }
          if (
            frame.t === "request" && frame.method === "layout.patch" &&
            frame.params?.rightCollapsed !== undefined
          ) railSaves.push(frame);
          server.send(message);
        });
        server.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as Frame;
          received.push(frame);
          if (gateReplacement && (gated ||= frame.t === "welcome")) {
            held.push({ frame, deliver: () => socket.send(message) });
          } else socket.send(message);
        });
        socket.onClose(() => {
          browserClosed = true;
          server.close();
        });
        server.onClose(() => {
          if (!browserClosed) socket.close();
        });
      });

      await openSession(state, page, session.id);
      const initial = received.map(prefsFrame).find((frame) => frame);
      expect(initial?.prefs.shellLayout.rightView).toBe("sessions");
      const originalEpoch = initial?.layoutCommits?.epoch;
      expect(originalEpoch).toEqual(expect.any(String));
      const panel = page.locator(".otk-right-panel");
      const timeline = panel.getByRole("tab", {
        name: "Timeline",
        exact: true,
      });
      const timelineContent = panel.locator(".otk-timeline");
      await timeline.click();
      await expect(timeline).toHaveAttribute("aria-selected", "true");
      await expect(timelineContent).toBeVisible();
      await expect(timelineContent.locator(".otk-timeline-preview"))
        .toHaveText(prompt);
      await expect.poll(() => attempts.length).toBe(1);
      expect(attempts[0].params?.expectedLayout).toEqual({
        epoch: originalEpoch,
        order: initial?.layoutCommits?.fields.rightView?.order ?? 0,
      });
      // Choosing a view also writes rightCollapsed=false. Join that independent
      // field's own preference publication before cutting the rightView flight.
      await expect.poll(() =>
        received.map(prefsFrame).some((frame) =>
          railSaves[0] &&
          frame?.layoutCommits?.fields.rightCollapsed?.request?.key ===
            railSaves[0].ref?.key
        )
      ).toBe(true);
      expect((await state.product("prefs.get", {})).shellLayout.rightView)
        .toBe("sessions");

      await panel.evaluate((element) => {
        const view = element.querySelector(".otk-timeline")!;
        const observation: PanelRestartObservation = {
          selections: [],
          panelStayedMounted: true,
          originalViewUnmounted: false,
          noticedFailure: false,
        };
        function sample(records: MutationRecord[] = []) {
          const selected = element.querySelector(
            '[aria-selected="true"][data-panel-view]',
          )?.getAttribute("data-panel-view") ?? null;
          if (observation.selections.at(-1) !== selected) {
            observation.selections.push(selected);
          }
          const removed = records.flatMap((record) =>
            Array.from(record.removedNodes)
          );
          observation.panelStayedMounted &&= element.isConnected &&
            element.getClientRects().length > 0 &&
            !removed.some((node) => node.contains(element));
          observation.originalViewUnmounted ||= !view.isConnected ||
            !view.getClientRects().length || removed.some((node) =>
              node.contains(view)
            );
          observation.noticedFailure ||=
            document.body.textContent?.includes("Layout not saved") === true;
        }
        (window as PanelRestartWindow).panelRestart = observation;
        sample();
        new MutationObserver(sample).observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["aria-selected", "hidden", "style"],
          characterData: true,
        });
      });
      let documents = 0;
      page.on("request", (request) => {
        if (request.resourceType() === "document") documents++;
      });
      gateReplacement = true;
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      const replacementPrefs = () => held.map(({ frame }) => prefsFrame(frame));
      await expect.poll(() => replacementPrefs().some(Boolean)).toBe(true);
      const restarted = replacementPrefs().find((frame) => frame)!;
      const newEpoch = restarted.layoutCommits?.epoch;
      expect(newEpoch).toEqual(expect.any(String));
      expect(newEpoch).not.toBe(originalEpoch);
      expect(restarted.layoutCommits?.fields.rightView).toBeUndefined();
      expect(restarted.prefs.shellLayout.rightView).toBe("sessions");
      await expect(timelineContent).toBeVisible();
      expect(attempts).toHaveLength(1);

      const deliverReplacement = (skipPreferencesBefore?: Frame) => {
        gateReplacement = false;
        for (const { frame, deliver } of held.splice(0)) {
          if (frame === skipPreferencesBefore) {
            skipPreferencesBefore = undefined;
          }
          if (skipPreferencesBefore && frame.t === "prefs") continue;
          deliver();
        }
      };
      if (competing) {
        const other = await page.context().newPage();
        try {
          const otherWire = await wire(other);
          await other.goto(page.url());
          await expect(other.locator('[data-panel-view="sessions"]'))
            .toHaveAttribute(
              "aria-selected",
              "true",
            );
          await other.getByRole("tab", { name: "Images", exact: true }).click();
          await expect(other.locator(".otk-task-images")).toBeVisible();
          const competingAttempt = () =>
            otherWire.sent.find(({ frame }) =>
              frame.t === "request" && frame.method === "layout.patch" &&
              frame.params?.rightView === "images"
            )?.frame;
          const winningFrame = () =>
            held.find(({ frame }) => {
              const live = prefsFrame(frame);
              const key = competingAttempt()?.ref?.key;
              return key && live && live.layoutCommits?.epoch === newEpoch &&
                live.prefs.shellLayout.rightView === "images" &&
                live.layoutCommits?.fields.rightView?.request?.key === key;
            })?.frame;
          await expect.poll(() => winningFrame() !== undefined).toBe(true);
          expect(competingAttempt()?.params?.expectedLayout).toEqual({
            epoch: newEpoch,
            order: 0,
          });
          expect((await state.product("prefs.get", {})).shellLayout.rightView)
            .toBe("images");
          await expect(timelineContent).toBeVisible();
          // The original page first consumes the authoritative live winner, not
          // the boot snapshot taken before the authenticated tab saved.
          deliverReplacement(winningFrame());
          await expect(panel.locator('[data-panel-view="images"]'))
            .toHaveAttribute(
              "aria-selected",
              "true",
            );
          await expect(panel.locator(".otk-task-images")).toBeVisible();
        } finally {
          await other.close();
        }
      } else {
        deliverReplacement();
        await expect.poll(() => attempts.length).toBe(2);
        expect(attempts[1].ref?.key).not.toBe(attempts[0].ref?.key);
        expect(attempts[1].params).toEqual({
          rightView: "timeline",
          expectedLayout: { epoch: newEpoch, order: 0 },
        });
        await expect(timelineContent).toBeVisible();
        expect((await state.product("prefs.get", {})).shellLayout.rightView)
          .toBe("sessions");
        releaseRebased!();
        await expect.poll(() =>
          received.find((frame) =>
            frame.t === "request.result" &&
            frame.ref?.key === attempts[1].ref?.key
          )?.outcome
        ).toMatchObject({ ok: true });
        expect((await state.product("prefs.get", {})).shellLayout.rightView)
          .toBe("timeline");
      }

      await expect(page.locator(".otk-server-status[data-connection=local]"))
        .toHaveAttribute("aria-label", /: connected;/);
      await expect(panel).toBeVisible();
      await expect(page.getByText("Layout not saved", { exact: true }))
        .toHaveCount(0);
      await expect(page.getByRole("button", { name: "Retry", exact: true }))
        .toHaveCount(0);
      expect(
        await page.evaluate(() => (window as PanelRestartWindow).panelRestart),
      )
        .toEqual({
          selections: competing ? ["timeline", "images"] : ["timeline"],
          panelStayedMounted: true,
          originalViewUnmounted: competing,
          noticedFailure: false,
        });
      expect(attempts).toHaveLength(competing ? 1 : 2);
      expect(railSaves).toHaveLength(1);
      expect(documents).toBe(0);
    },
  );
}

test("sessions.panel-save-rejection-keeps-choice-and-offers-retry", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const attempts: Frame[] = [];
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString()) as Frame;
      if (
        frame.t === "request" && frame.method === "layout.patch" &&
        frame.params?.rightCollapsed === true
      ) {
        attempts.push(frame);
        if (attempts.length === 1) {
          socket.send(JSON.stringify({
            t: "request.rejected",
            ref: frame.ref,
            error: {
              code: "action.rejected",
              retry: "new-intent",
              diagnosticID: "held-save",
            },
          }));
          return;
        }
      }
      server.send(message);
    });
  });
  await openSession(state, page, "tstv1-otk");
  await page.locator(".otk-panel-collapse").click();
  await expectCollapsedRightRail(page);
  await expect(page.getByText("Layout not saved", { exact: true }))
    .toBeVisible();
  expect((await state.product("prefs.get", {})).shellLayout.rightCollapsed)
    .toBe(false);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () =>
    (await state.product("prefs.get", {})).shellLayout.rightCollapsed
  ).toBe(true);
  expect(attempts).toHaveLength(2);
  expect(attempts[1].ref?.key).not.toBe(attempts[0].ref?.key);
  await expectCollapsedRightRail(page);
});

test("sessions.pane-disclosure-keys-region-and-focus", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSession(state, page, "tstv1-otk");
  const right = page.locator(".otk-panel-collapse");
  const left = page.locator(".otk-corner-left");
  await disclosureArrows(right, true);
  await disclosureArrows(left, true);
  const region = await controlledRegion(right);
  await right.press("ArrowLeft");
  await expect(region).toBeHidden();
  await expect(right).toBeFocused();
  await right.press("ArrowRight");
  await expect(region).toBeVisible();
  for (const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.screenshot({
      path: info.outputPath(`pane-disclosure-${name}.png`),
    });
  }
});
test(
  "sessions.registered-panel-lifetime-native-resize-persistence-and-fallback",
  { tag: ["@sessions", "@contracts", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk");
    const panel = page.locator(".otk-right-panel");
    const width = () => panel.evaluate((e) => e.getBoundingClientRect().width);
    await expect.poll(width).toBe(320);
    await expect(
      page.locator("[data-panel-view=unavailable], [data-unavailable]"),
    ).toHaveCount(0);
    await page.locator('[data-panel-view="external-view"]').click();
    await expect(page.locator("[data-external-view]")).toHaveText(
      state.directory,
    );
    await expect(page.locator(".otk-project-sessions")).toHaveCount(0);
    const separator = page.getByRole("separator", {
      name: "Right panel width",
    });
    const box = await separator.boundingBox();
    expect(box).not.toBeNull();
    const x = box!.x + box!.width / 2, y = box!.y + box!.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await expect.poll(() => separator.evaluate((e) => e.hasPointerCapture(1)))
      .toBe(true);
    await page.mouse.move(x - 80, y);
    await page.mouse.up();
    await expect.poll(width).toBe(400);
    await page.reload();
    await expect(page.locator("[data-external-view]")).toBeVisible();
    await expect.poll(width).toBe(400);
    await separator.click();
    await separator.press("End");
    await expect.poll(width).toBe(480);
    await separator.press("Home");
    await expect.poll(width).toBe(280);
    await page.locator(".otk-panel-collapse").click();
    await expect(panel).toBeHidden();
    await expect(page.locator("[data-external-view],.otk-project-sessions"))
      .toHaveCount(0);
    await expectCollapsedRightRail(page);
    await page.locator('.otk-right-rail [data-panel-view="sessions"]').click();
    await expect(panel).toBeVisible();
    await expect(page.locator(".otk-panel-content")).toHaveAttribute(
      "aria-label",
      "Sessions",
    );
    await page.locator(".otk-panel-collapse").click();
    const external = page.locator(
      '.otk-right-rail [data-panel-view="external-view"]',
    );
    await external.focus();
    await external.press("Enter");
    await expect(page.locator("[data-external-view]")).toBeVisible();
    await page.locator(".otk-panel-collapse").click();
    await expect(panel).toBeHidden();
    await page.reload();
    await expect(panel).toBeHidden();
    await page.getByRole("button", { name: "Open right panel", exact: true })
      .click();
    await expect(page.locator("[data-external-view]")).toBeVisible();
    await expect.poll(width).toBe(280);
    const prefs = await state.product("prefs.get", {});
    expect(prefs.shellLayout).toMatchObject({
      rightView: "external-view",
      rightWidth: 280,
      rightCollapsed: false,
    });
    await state.product("prefs.set", {
      key: "shellLayout",
      value: { ...prefs.shellLayout, rightView: "uninstalled-view" },
    });
    await expect(page.locator("[data-panel-view=sessions]")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect((await state.product("prefs.get", {})).shellLayout.rightView).toBe(
      "uninstalled-view",
    );
    await page.setViewportSize({ width: 1000, height: 800 });
    await expect.poll(() =>
      page.evaluate(() =>
        Math.abs(
          document.querySelector(".otk-main")!.getBoundingClientRect().right -
            document.querySelector(".otk-right-panel")!.getBoundingClientRect()
              .left,
        )
      )
    ).toBeLessThan(.5);
  },
);
