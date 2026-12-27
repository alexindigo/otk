// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import type { MessagePolicy } from "@otk/protocol";
test.use({ profile: "messages-temperature" });
test(
  "messages.warm-cold-selected-demand-drafts",
  { tag: ["@messages"] },
  async ({ isolatedState: state, page }, info) => {
    test.setTimeout(180_000);
    // The retention owner is createTranscripts' browser Date/setTimeout clock.
    // Install before navigation; native/provider deadlines remain on real time.
    const epoch = new Date("2000-01-01T00:00:00Z");
    await page.clock.install({ time: epoch });
    // Establish paused time before constructing any app/transport timers. A
    // later large jump would also expire the connection's silence watchdog.
    await page.clock.pauseAt(new Date(epoch.getTime() + 1000));
    const tick = async <T>(run: () => Promise<T>): Promise<T> => {
      let done = false, result: T | undefined, failure: unknown;
      const task = run().then((value) => {
        result = value;
      }, (error) => {
        failure = error;
      }).finally(() => {
        done = true;
      });
      await expect.poll(async () => {
        await page.clock.runFor(32);
        return done;
      }, { timeout: 120_000 }).toBe(true);
      await task;
      if (failure) throw failure;
      return result!;
    };
    // Demand-loading plan 1.2/1.8: opening needs the newest demanded body,
    // independently of the viewport's speculative older-page reserve.
    const open = (id: string) =>
      tick(async () => {
        await state.product("layout.patch", {
          rightCollapsed: false,
          rightView: "sessions",
        });
        if (!page.url().startsWith(state.url)) {
          await page.goto(`${state.url}/#/local/${id}`);
        } else {
          if (!await page.locator(`[data-session="${id}"]`).count()) {
            const session = await state.product("session.get", {
              sessionID: id,
            });
            await page.locator(
              `[data-project=${
                JSON.stringify(session.directory)
              }] .otk-project-open`,
            ).click();
          }
          await page.locator(`[data-session="${id}"]`).click();
        }
        await expect(page).toHaveURL(new RegExp(`${id}$`));
        await expect(promptBox(page)).toBeAttached();
        await expect(page.locator(".otk-message-flow")).toContainText(
          id === b.id ? "Beta prompt 24" : "Alpha prompt 24",
        );
      });
    const held = await state.queue(
      ["The cold scope is current again."],
      "held",
    );
    const a = await state.native<{ id: string }>("/session", "POST", {
      title: "Temperature project A",
      messages: Array.from(
        { length: 25 },
        (_, i) => ({ parts: [{ type: "text", text: `Alpha prompt ${i}` }] }),
      ),
    });
    const b = await state.controller.call<{ id: string }>("nativeRequest", {
      lease: state.lease.lease,
      path: "/session",
      method: "POST",
      project: "secondary",
      body: {
        title: "Temperature project B",
        messages: Array.from(
          { length: 25 },
          (_, i) => ({ parts: [{ type: "text", text: `Beta prompt ${i}` }] }),
        ),
      },
    });
    const capture = await wire(page);
    // With the browser clock paused, readiness joins must advance its render
    // frames too. Each observation advances one bounded frame pair; real I/O
    // is still admitted/settled by the controller and genuine wire results.
    const paint = async (text: string) => {
      await expect.poll(async () => {
        await page.clock.runFor(32);
        return await page.locator(".otk-message-flow").textContent();
      }).toContain(text);
    };
    const pages = (id: string) =>
      capture.sent.filter(({ frame }) =>
        frame.method === "session.messages" && frame.params?.sessionID === id
      );
    const settled = (id: string, since = 0) => {
      // Released reads have no successful result. Correlate the new lifetime's
      // responses by request identity rather than comparing unlike totals.
      const keys = new Set(
        pages(id).slice(since).map(({ frame }) => frame.ref!.key),
      );
      return capture.received.filter((frame) =>
        frame.t === "request.result" && keys.has(frame.ref?.key ?? "") &&
        (frame.outcome as { ok: boolean; result?: { items?: unknown[] } })
          ?.ok &&
        (frame.outcome as { result?: { items?: unknown[] } })?.result?.items
      );
    };
    await page.setViewportSize({ width: 1280, height: 900 });
    // Warm both real scope owners before measuring a warm return. A first-ever
    // B acquisition is independent work and must not consume A's cooling window.
    // A selected viewport may reserve older bodies after its newest page paints.
    // Keep that speculative reserve pending while proving the open boundary.
    capture.hold((frame, request) =>
      request?.method === "session.messages" &&
        request.params?.sessionID === b.id && !!request.params?.before ||
      frame.t === "load.chunk" &&
        (frame.load as {
            scope?: { sessionID?: string };
            boundary?: { before?: string };
          })
            ?.scope?.sessionID === b.id &&
        !!(frame.load as { boundary?: { before?: string } })?.boundary?.before
    );
    await open(b.id);
    await tick(() => expect.poll(() => capture.held.length).toBeGreaterThan(0));
    await paint("Beta prompt 24");
    capture.release();
    await open(a.id);
    await tick(() =>
      expect.poll(() => settled(a.id).length).toBeGreaterThanOrEqual(2)
    );
    await promptBox(page).fill(
      "Unsent temperature draft",
    );
    // Source admission precedes viewport/follow settlement. Borrow the known
    // newest source only once it is visibly rendered with installed fonts, not
    // an incidental row from an intermediate virtual range.
    await tick(() =>
      page.evaluate(() => document.fonts.ready.then(() => true))
    );
    const borrowed = "Alpha prompt 24";
    await tick(() =>
      expect.poll(() =>
        page.locator(".otk-message-flow p").evaluateAll((rows) => {
          const v = document.querySelector(".otk-messages")!
            .getBoundingClientRect();
          return rows.filter((e) => {
            const r = e.getBoundingClientRect();
            return r.bottom > v.top && r.top < v.bottom;
          }).map((e) => e.textContent);
        })
      ).toContain(borrowed)
    );
    const policy = capture.received.find((frame) => frame.t === "welcome")!
      .messages as MessagePolicy;
    expect(policy.coolms).toBeGreaterThan(0);
    expect(policy.preloadms).toBeGreaterThan(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    const beta = await state.product("session.get", { sessionID: b.id });
    await tick(() =>
      page.locator(
        `[data-project=${JSON.stringify(beta.directory)}] .otk-project-open`,
      )
        .click()
    );
    await tick(() => page.locator(`[data-session="${b.id}"]`).click());
    await page.clock.runFor(32);
    await expect(page).toHaveURL(new RegExp(b.id + "$"));
    await paint("Beta prompt 24");
    capture.hold((frame, request) =>
      frame.t === "request.result" && request?.method === "session.messages" &&
      request.params?.sessionID === a.id
    );
    const start = performance.now();
    // Warm source is the intended readiness while new page results stay held.
    const alpha = await state.product("session.get", { sessionID: a.id });
    await tick(() =>
      page.locator(
        `[data-project=${JSON.stringify(alpha.directory)}] .otk-project-open`,
      )
        .click()
    );
    await tick(() => page.locator(`[data-session="${a.id}"]`).click());
    await page.clock.runFor(32);
    await expect(page).toHaveURL(new RegExp(a.id + "$"));
    await expectPrompt(promptBox(page), "Unsent temperature draft");
    await paint(borrowed);
    await info.attach("warm-retained-source-ms", {
      body: JSON.stringify({
        ms: performance.now() - start,
        heldNewPages: true,
      }),
      contentType: "application/json",
    });
    capture.release();
    await open(b.id);
    const subscriptions = () =>
      capture.sent.filter(({ frame }) =>
        frame.t === "unsubscribe" && frame.sessionID === a.id
      ).length;
    const openedReleases = subscriptions();
    const openedReads = pages(a.id).length;
    await page.clock.fastForward(policy.coolms + 1);
    expect(subscriptions(), "an opened session stays subscribed past coolms")
      .toBe(openedReleases);
    await expect(page.locator(".otk-message-flow")).not.toContainText(
      "Alpha prompt",
    );
    await open(a.id);
    await paint(borrowed);
    await expectPrompt(promptBox(page), "Unsent temperature draft");
    expect(pages(a.id).length, "opened rows survive without a new read").toBe(
      openedReads,
    );
    await open(b.id);
    // In the new document A was never opened, so its idle preload still cools.
    const coldPage = capture.sent.length;
    await tick(() => page.reload());
    await paint("Beta prompt 24");
    await page.clock.fastForward(policy.coolms + policy.preloadms + 1);
    expect(
      capture.sent.slice(coldPage).filter(({ frame }) =>
        (frame.t === "subscribe" || frame.t === "unsubscribe") &&
        frame.sessionID === a.id
      ).at(-1)?.frame.t ?? "unsubscribe",
    ).toBe("unsubscribe");
    const before = pages(a.id).length;
    const warmed = capture.received.length;
    // This document can continue from its saved copy of A, without any page.
    const resumed = (since: number) =>
      capture.received.slice(since).some((frame) =>
        frame.t === "transcript.resume" && frame.sessionID === a.id &&
        !!frame.delta
      );
    await state.native(`/session/${a.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: "Wake the cold project" }],
    });
    await tick(() =>
      expect(page.locator(`[data-project="${state.directory}"]`))
        .toHaveAttribute("data-rollup", "working")
    );
    const initialReads = () =>
      pages(a.id).filter(({ frame }) => !frame.params?.before).length;
    // D82 warms working sessions even when neither scope nor project is open.
    await tick(() =>
      expect.poll(() => resumed(warmed) || settled(a.id, before).length >= 2)
        .toBe(true)
    );
    const initialBeforeClick = initialReads();
    expect(page.url().endsWith(a.id)).toBe(false);
    await page.getByRole("button", { name: "Collapse projects", exact: true })
      .click();
    await page.getByRole("button", {
      name: "Collapse right panel",
      exact: true,
    }).click();
    await expect(page.locator(`.otk-project-inbox`)).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await expect(page.locator(".otk-right-panel")).toBeHidden();
    await expect(page.locator(`[data-project="${state.directory}"]`))
      .toHaveAttribute("data-rollup", "working");
    await page.getByRole("button", { name: "Expand projects", exact: true })
      .click();
    await open(a.id);
    await page.clock.runFor(32);
    await expectPrompt(promptBox(page), "Unsent temperature draft");
    await paint("Wake the cold project");
    expect(initialReads()).toBe(initialBeforeClick);
    // D82 does not cool a live session or start a new body lifetime on finish.
    await open(b.id);
    // Reconstruct on B while A works: A is now a never-opened supervised body.
    const supervisedReads = pages(a.id).length;
    const supervised = capture.received.length;
    await tick(() => page.reload());
    await paint("Beta prompt 24");
    await tick(() =>
      expect.poll(() =>
        resumed(supervised) || settled(a.id, supervisedReads).length >= 2
      ).toBe(true)
    );
    await page.clock.fastForward(policy.coolms + 1);
    const expiredSubscriptions =
      capture.sent.filter(({ frame }) =>
        frame.t === "unsubscribe" && frame.sessionID === a.id
      ).length;
    const beforeFinish = pages(a.id).length;
    await state.release(held.gate);
    await tick(() =>
      expect(page.locator(`[data-project="${state.directory}"]`))
        .toHaveAttribute("data-rollup", "finished")
    );
    expect(pages(a.id).length).toBe(beforeFinish);
    const finishedInitial = initialReads();
    await page.clock.fastForward(policy.preloadms + 1);
    await expect.poll(() =>
      capture.sent.filter(({ frame }) =>
        frame.t === "unsubscribe" && frame.sessionID === a.id
      ).length
    ).toBe(expiredSubscriptions);
    // Another client sees the finish. Without selection in this document, the
    // ordinary background body must unsubscribe after its retention expires.
    const { inbox } = await state.product("inbox.get", {});
    const finished = Object.values(inbox.entities ?? {}).find((entity) =>
      entity.kind === "session" && entity.id === a.id
    )!;
    await state.product("sessions.seen", {
      sessionID: a.id,
      terminal: finished.terminal!,
      ...(finished.runID ? { runID: finished.runID } : {}),
    });
    await page.clock.fastForward(policy.coolms + policy.preloadms + 1);
    await expect.poll(subscriptions).toBeGreaterThan(expiredSubscriptions);
    await open(a.id);
    expect(initialReads()).toBeGreaterThan(finishedInitial);
    // Both retention deadlines are now observed. Resume normal animation frames
    // so the retained measured viewport can show its final tail.
    await page.clock.resume();
    await expect(page.locator(".otk-message-flow")).toContainText(
      "The cold scope is current again.",
    );
    await expect(page.locator(`[data-session="${a.id}"]`)).toHaveAttribute(
      "data-status",
      "idle",
    );
  },
);
