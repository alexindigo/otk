// SPDX-License-Identifier: LGPL-3.0-only
import type { CDPSession } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  crumbContextMeter,
  crumbRow,
  newSessionInTask,
  seedSessionTask,
  taskCrumb,
} from "../../pages/crumbs.ts";
import { activity } from "../../pages/sessions.ts";

// The one call site for visibleCrumbs is OverflowRow's presented callback.
// Coverage counts the real callback without changing the application bundle.
async function presentedCoverage(cdp: CDPSession) {
  const { result } = await cdp.send("Profiler.takePreciseCoverage");
  for (const script of result) {
    if (!script.url.includes("/assets/")) continue;
    const { scriptSource } = await cdp.send("Debugger.getScriptSource", {
      scriptId: script.scriptId,
    });
    const call = scriptSource.indexOf(".visibleCrumbs(");
    if (call < 0) continue;
    let callback:
      | { startOffset: number; endOffset: number; count: number }
      | undefined;
    for (const fn of script.functions) {
      const range = fn.ranges[0];
      if (
        range.startOffset <= call && range.endOffset > call &&
        (!callback || range.startOffset > callback.startOffset)
      ) callback = range;
    }
    if (callback) return { scriptID: script.scriptId, callback };
  }
  throw new Error(
    "OverflowRow presented callback was not covered during setup",
  );
}

test.describe("assigned-session breadcrumb", () => {
  test.use({ profile: "contract-sessions-tabs" });
  test("sessions.2-332-current-assigned-crumb-does-not-move-or-readmit", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const root = "tstv1-otk", peer = "tstv1-second";
    const task = await seedSessionTask(state, root, "Breadcrumb stability");
    await state.product("tasks.sessions", {
      id: task.id,
      sessions: [root, peer],
    });
    await state.product("sessions.opened", { sessionID: root, opened: true });
    await state.product("sessions.opened", { sessionID: peer, opened: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    const wiretap = await wire(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Debugger.enable");
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.startPreciseCoverage", {
      callCount: true,
      detailed: true,
    });

    try {
      await openSession(state, page, root);
      const crumb = taskCrumb(page, root);
      await expect(crumb).toHaveAttribute("aria-current", "page");
      await expect(taskCrumb(page, peer)).toBeVisible();
      await expect(crumbContextMeter(page)).toHaveAttribute(
        "data-tokens",
        "2670",
      );

      await expect(crumbRow(page)).toHaveAttribute("data-trail-kind", "task");
      await expect(newSessionInTask(page)).toBeVisible();
      await expect(crumb).toHaveAttribute("aria-busy", "false");
      await crumb.hover();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
      });

      const { scriptID, callback } = await presentedCoverage(cdp);
      expect(callback.count, "setup exercised OverflowRow.presented")
        .toBeGreaterThan(0);
      for (const click of ["click-1", "click-2"]) {
        await test.step(click, async () => {
          const before = wiretap.sent.length;
          const witness = await crumbRow(page).evaluateHandle((row) => {
            function geometry() {
              return Array.from(
                row.querySelectorAll(
                  ".otk-trail-link, [data-crumb], .otk-context-meter",
                ),
              ).flatMap((el) => {
                const { x, y, width, height } = el.getBoundingClientRect();
                if (
                  !width || !height ||
                  getComputedStyle(el).visibility === "hidden"
                ) {
                  return [];
                }
                return [{
                  key: el.getAttribute("data-crumb") ?? el.className,
                  x,
                  y,
                  width,
                  height,
                }];
              });
            }
            const initial = geometry();
            const samples: { phase: string; boxes: typeof initial }[] = [];
            const statuses = new Set<Node>();
            const newSession = row.querySelector(".otk-new-session")!;
            const trailKinds = new Set([row.getAttribute("data-trail-kind")]);
            let removedNewSession = false;
            function sample(event: Event) {
              samples.push({ phase: event.type, boxes: geometry() });
            }
            const observer = new MutationObserver((records) => {
              for (const record of records) {
                if (record.attributeName === "data-trail-kind") {
                  trailKinds.add(record.oldValue);
                }
                for (const node of Array.from(record.removedNodes)) {
                  if (node.contains(newSession)) removedNewSession = true;
                }
                for (const node of Array.from(record.addedNodes)) {
                  if (!(node instanceof Element)) continue;
                  const status = "[role=status]";
                  for (
                    const candidate of [
                      ...(node.matches(status) ? [node] : []),
                      ...Array.from(node.querySelectorAll(status)),
                    ]
                  ) {
                    if (candidate.textContent?.trim() === "Working...") {
                      statuses.add(candidate);
                    }
                  }
                }
              }
              trailKinds.add(row.getAttribute("data-trail-kind"));
              samples.push({ phase: "mutation", boxes: geometry() });
            });
            row.addEventListener("pointerdown", sample, {
              capture: true,
              once: true,
            });
            row.addEventListener("click", sample, {
              capture: true,
              once: true,
            });
            observer.observe(row, {
              subtree: true,
              childList: true,
              attributes: true,
              attributeOldValue: true,
              attributeFilter: ["aria-busy", "hidden", "data-trail-kind"],
            });
            return {
              observer,
              proof: () => ({
                initial,
                samples: [...samples, { phase: "settled", boxes: geometry() }],
                working: statuses.size,
                trailKinds: [...trailKinds],
                newSessionStayedMounted: !removedNewSession &&
                  newSession.isConnected &&
                  row.querySelector(".otk-new-session") === newSession,
              }),
            };
          });

          try {
            await crumb.click();
            const proof = await witness.evaluate(async (w) => {
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve())
                )
              );
              w.observer.disconnect();
              return w.proof();
            });
            const destinations = wiretap.sent.slice(before).filter((
              { frame },
            ) => frame.method === "tasks.destination");
            const { result } = await cdp.send("Profiler.takePreciseCoverage");
            let recomputations = 0;
            for (const script of result) {
              if (script.scriptId !== scriptID) continue;
              for (const fn of script.functions) {
                const { startOffset, endOffset, count } = fn.ranges[0];
                if (
                  startOffset === callback.startOffset &&
                  endOffset === callback.endOffset
                ) {
                  recomputations += count;
                }
              }
            }
            await info.attach(`current-crumb-stability-${click}`, {
              body: JSON.stringify(
                { ...proof, recomputations, destinations },
                null,
                2,
              ),
              contentType: "application/json",
            });
            expect(proof.initial.map(({ key }) => key)).toEqual(
              expect.arrayContaining([root, peer, "otk-context-meter"]),
            );
            expect(proof.samples.map(({ phase }) => phase)).toEqual(
              expect.arrayContaining(["pointerdown", "click", "settled"]),
            );
            for (const { phase, boxes } of proof.samples) {
              expect.soft(
                boxes,
                `${click} ${phase}: every crumb and meter rect`,
              )
                .toEqual(proof.initial);
            }
            expect.soft(proof.trailKinds, `${click}: trail kinds`).toEqual([
              "task",
            ]);
            expect.soft(
              proof.newSessionStayedMounted,
              `${click}: new session button stays mounted`,
            ).toBe(true);
            expect.soft(proof.working, '"Working..." node insertions').toBe(0);
            expect.soft(recomputations, "OverflowRow presented recomputations")
              .toBe(0);
            expect.soft(destinations, "redundant tasks.destination calls")
              .toEqual([]);
            await expect(crumb).toHaveAttribute("aria-current", "page");
            await expect(crumb).toHaveAttribute("aria-busy", "false");
          } finally {
            await witness.evaluate(({ observer }) => observer.disconnect());
            await witness.dispose();
          }
        });
      }
    } finally {
      await cdp.send("Profiler.stopPreciseCoverage");
      await cdp.detach();
    }
  });

  test("sessions.2-340-current-previewed-crumb-keeps-creation-control", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const root = "tstv1-otk";
    await seedSessionTask(state, root, "Previewed breadcrumb");
    await state.product("layout.patch", { leftCollapsed: false });
    await activity(state, root, "hold");
    await page.setViewportSize({ width: 1440, height: 900 });
    const frames = await wire(page);
    await page.goto(state.url);
    // Project attention can preview an assigned session before it is opened.
    const project = page.locator(
      `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
    );
    await project.getByRole("button", { name: /open session in/i }).click();
    const crumb = taskCrumb(page, root);
    await expect(crumb).toHaveAttribute("aria-current", "page");
    await expect(crumb).toHaveAttribute("aria-busy", "false");
    await expect(crumbRow(page)).toHaveAttribute("data-trail-kind", "task");
    await expect(newSessionInTask(page)).toBeVisible();
    expect(
      frames.sent.some(({ frame }) =>
        frame.method === "sessions.opened" && frame.params?.sessionID === root
      ),
    ).toBe(false);
    await crumb.hover();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
    });

    const witness = await crumbRow(page).evaluateHandle((row, root) => {
      const current = row.querySelector(`[data-crumb="${root}"]`)!;
      const newSession = row.querySelector(".otk-new-session")!;
      const crumbX = current.getBoundingClientRect().x;
      const buttonX = newSession.getBoundingClientRect().x;
      let maxDxPx = 0;
      let newSessionRemoved = false;
      function sample() {
        maxDxPx = Math.max(
          maxDxPx,
          Math.abs(current.getBoundingClientRect().x - crumbX),
          newSession.isConnected
            ? Math.abs(newSession.getBoundingClientRect().x - buttonX)
            : 0,
        );
      }
      const observer = new MutationObserver((records) => {
        newSessionRemoved ||= records.some(({ removedNodes }) =>
          Array.from(removedNodes).some((node) => node.contains(newSession))
        );
        sample();
      });
      observer.observe(row, { childList: true, subtree: true });
      return {
        observer,
        proof() {
          sample();
          return {
            maxDxPx,
            newSessionSameInstance: !newSessionRemoved &&
              newSession.isConnected &&
              row.querySelector(".otk-new-session") === newSession,
          };
        },
      };
    }, root);
    frames.hold((frame, request) =>
      frame.t === "request.result" && request?.method === "tasks.destination" &&
      request.params?.sessionID === root
    );
    try {
      await crumb.click();
      await expect.poll(() => frames.held.length).toBe(1);
      const pending = await witness.evaluate((w) => w.proof());
      frames.release();
      await expect(crumb).toHaveAttribute("aria-current", "page");
      await expect(crumb).toHaveAttribute("aria-busy", "false");
      await expect(newSessionInTask(page)).toBeVisible();
      const settled = await witness.evaluate((w) => w.proof());
      await info.attach("same-session-pending-create-offer", {
        body: JSON.stringify({ pending, settled }),
        contentType: "application/json",
      });
      for (const [phase, proof] of Object.entries({ pending, settled })) {
        expect.soft(proof.newSessionSameInstance, phase).toBe(true);
        expect.soft(proof.maxDxPx, phase).toBe(0);
      }
    } finally {
      frames.release();
      await witness.evaluate(({ observer }) => observer.disconnect());
      await witness.dispose();
    }
  });
});

test.describe("explicit termination status", () => {
  test.use({ profile: "messages-tools" });
  test("sessions.2-332-terminate-keeps-explicit-pending-status", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    test.skip(
      !state.controller.info!.version.startsWith("2."),
      "Only V2 exposes independent native shell termination",
    );
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Termination status owner",
    });
    await seedSessionTask(state, session.id, "Termination status");
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const command = "exec sleep 90";
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "bash",
        input: { command, description: "Run a shell job", background: true },
      },
    });
    await state.queue(["The agent can continue."]);
    const continuation = await state.queue(["Shell result received."], "held");
    try {
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Start a shell job" }],
      });
      await expect(page.getByText("The agent can continue.", { exact: true }))
        .toBeVisible();
      await page.getByRole("button", { name: "Running work: 1 shell" }).click();
      const list = page.getByRole("list", { name: "Running shells" });
      const terminate = list.getByRole("button", {
        name: `Terminate ${command}`,
      });
      await expect(terminate).toBeVisible();
      frames.hold((frame, request) =>
        frame.t === "inbox.patch" || request?.method === "shell.terminate"
      );
      await terminate.click();
      await expect(terminate).toHaveAttribute("aria-busy", "true");
      await expect(
        list.getByRole("status").filter({ hasText: "Terminating..." }),
      )
        .toBeVisible();
      await expect.poll(() =>
        frames.held.some(({ request }) => request?.method === "shell.terminate")
      ).toBe(true);
    } finally {
      frames.release();
      await state.release(continuation.gate);
    }
    await expect(page.getByText("Terminating...", { exact: true })).toHaveCount(
      0,
    );
  });
});
