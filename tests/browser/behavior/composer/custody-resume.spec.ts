// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 6 (user issue 2.277): a Send in the browser's custody is
// delivered automatically, exactly once, through a lost frame, a lost
// acknowledgement, a reload, a closed tab and a deploy with the old tab
// open. No failure notice and no manual button appear on the way.
import type { Page } from "@playwright/test";
import { expectPrompt } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt, reply } from "../../pages/composer.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test.use({ profile: "isolated" });

const tag = ["@composer", "@messages", "@transport", "@isolated"];
const nextBuild = "custody-next-build";

type Frame = {
  t: string;
  method?: string;
  ref?: { key: string };
  params?: { messageID?: string };
  sidecar?: { build?: string };
};

/** A socket and document route with the barriers 2.277 names: drop the
 * outbound Send before OTK sees it, hold its acknowledgement after OTK
 * committed it, and serve a new build on the next welcome. */
async function custodyRoute(page: Page) {
  const route = {
    /** Drop this many outbound enqueue frames. */
    drop: 0,
    /** Hold enqueue results until released. */
    holdResults: false,
    /** Welcomes and health report the next build. */
    next: false,
    enqueued: [] as Frame[],
    held: [] as (() => void)[],
    documents: 0,
  };
  const methods = new Map<string, string>();
  await page.routeWebSocket("**/api/ws", (client) => {
    const server = client.connectToServer();
    client.onMessage((message) => {
      const frame = parseWsTestFrame<Frame>(message);
      if (frame.t === "request" && frame.ref) {
        methods.set(frame.ref.key, frame.method ?? "");
      }
      if (frame.method === "session.outbox.enqueue") {
        route.enqueued.push(frame);
        if (route.drop > 0) {
          route.drop--;
          return;
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = parseWsTestFrame<Frame>(message);
      if (frame.t === "welcome" && route.next && frame.sidecar) {
        frame.sidecar.build = nextBuild;
        return client.send(JSON.stringify(frame));
      }
      if (
        route.holdResults && frame.t === "request.result" &&
        methods.get(frame.ref?.key ?? "") === "session.outbox.enqueue"
      ) {
        route.held.push(() => client.send(message));
        return;
      }
      client.send(message);
    });
    client.onClose(() => void server.close());
    server.onClose(() => void client.close());
  });
  await page.route(/\/api\/health(?:\?|$)/, async (request) => {
    if (!route.next) return request.continue();
    const response = await request.fetch();
    if (!response.ok()) return request.fulfill({ response });
    return request.fulfill({
      response,
      json: { ...await response.json(), build: nextBuild },
    });
  });
  await page.route("**/*", (request) => {
    if (request.request().resourceType() === "document") route.documents++;
    return request.fallback();
  });
  return route;
}

/** The new build's document: keep the real response, change its build. */
async function nextDocument(page: Page) {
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

/** Send once; its identity is the one its enqueue frame carries (the
 * bubble can turn into native's own at once). */
async function sendOne(
  page: Page,
  route: Awaited<ReturnType<typeof custodyRoute>>,
  text: string,
) {
  const before = route.enqueued.length;
  await prompt(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => route.enqueued.length).toBeGreaterThan(before);
  const messageID = route.enqueued[before].params!.messageID!;
  await expect(page.locator(`[data-message="${messageID}"]`)).toBeVisible();
  await expectPrompt(prompt(page), "");
  return messageID;
}

/** Exactly once: one native user message with this ID, one bubble, no
 * failure and no manual action anywhere. */
async function deliveredOnce(
  state: TestState,
  page: Page,
  sessionID: string,
  messageID: string,
  answer: string,
) {
  await reply(state, page, sessionID, answer);
  const entry = page.locator(`[data-message="${messageID}"]`);
  // Committed by this page, or native's own bubble after an upgrade: never
  // still pending and never failed.
  await expect(entry).toHaveCount(1);
  await expect.poll(async () =>
    (await entry.getAttribute("data-send-state")) ?? "native"
  ).toMatch(/^(committed|native)$/);
  const users = (await state.native<{ info: { id: string; role: string } }[]>(
    `/session/${sessionID}/message`,
  )).filter(({ info }) => info.role === "user").map(({ info }) => info.id);
  expect(users).toEqual([messageID]);
  await expect(page.locator('[data-send-state="failed"]')).toHaveCount(0);
  await expect(page.getByText("did not reach", { exact: false })).toHaveCount(
    0,
  );
  for (const name of ["Send again", "Reload"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  }
}

async function session(state: TestState, page: Page, title: string) {
  const created = await state.native<{ id: string }>("/session", "POST", {
    title,
  });
  await openSession(state, page, created.id);
  return created.id;
}

test("composer.custody-resume a dropped Send is delivered once after reload", {
  tag,
}, async ({ isolatedState: state, page }) => {
  const route = await custodyRoute(page);
  const id = await session(state, page, "Dropped Send");
  const answer = "The dropped Send arrived once.";
  await state.queue([answer]);
  route.drop = 1;
  const messageID = await sendOne(
    page,
    route,
    "Deliver this although it was lost.",
  );
  await expect.poll(() => route.enqueued.length).toBe(1);
  await page.reload();
  await deliveredOnce(state, page, id, messageID, answer);
  // The same identity went out again; nothing else did.
  expect(route.enqueued.map((frame) => frame.params?.messageID)).toEqual([
    messageID,
    messageID,
  ]);
});

test(
  "composer.custody-resume a lost acknowledgement is not sent twice after reload",
  {
    tag,
  },
  async ({ isolatedState: state, page }) => {
    const route = await custodyRoute(page);
    const id = await session(state, page, "Lost acknowledgement");
    const answer = "Committed before its acknowledgement was lost.";
    await state.queue([answer]);
    route.holdResults = true;
    const messageID = await sendOne(
      page,
      route,
      "Admitted, but the reply is lost.",
    );
    await expect.poll(() => route.held.length).toBe(1);
    route.held.splice(0);
    route.holdResults = false;
    await page.reload();
    await deliveredOnce(state, page, id, messageID, answer);
  },
);

test(
  "composer.custody-resume a closed tab's Send is delivered by the next tab",
  {
    tag,
  },
  async ({ isolatedState: state, page }) => {
    const route = await custodyRoute(page);
    const id = await session(state, page, "Closed tab");
    const answer = "Another tab delivered it.";
    await state.queue([answer]);
    route.drop = 1;
    const messageID = await sendOne(
      page,
      route,
      "Deliver this after the tab closed.",
    );
    await expect.poll(() => route.enqueued.length).toBe(1);
    const context = page.context();
    await page.close();
    const next = await context.newPage();
    await custodyRoute(next);
    await next.goto(`${state.url}/#/local/${id}`);
    await deliveredOnce(state, next, id, messageID, answer);
  },
);

for (const barrier of ["before-write", "after-commit"] as const) {
  test(
    `composer.custody-resume a deploy mid-Send ${barrier} upgrades the open tab and delivers once`,
    {
      tag,
    },
    async ({ isolatedState: state, page }) => {
      const route = await custodyRoute(page);
      const id = await session(state, page, `Deploy ${barrier}`);
      const answer = `Delivered across the deploy ${barrier}.`;
      await state.queue([answer]);
      // Before write: OTK never sees the Send. After commit: OTK admitted it
      // and its acknowledgement is lost with the old server.
      if (barrier === "before-write") route.drop = 1;
      else route.holdResults = true;
      const messageID = await sendOne(
        page,
        route,
        `Send through a deploy ${barrier}.`,
      );
      await prompt(page).fill("A newer draft is typed after Send.");
      await expect.poll(() =>
        barrier === "before-write" ? route.enqueued.length : route.held.length
      ).toBe(1);
      const documents = route.documents;
      route.held.splice(0);
      route.holdResults = false;
      route.next = true;
      await nextDocument(page);
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      // The open tab upgrades itself; nobody clicks Reload.
      await expect.poll(() => route.documents).toBe(documents + 1);
      await expectPrompt(prompt(page), "A newer draft is typed after Send.");
      await deliveredOnce(state, page, id, messageID, answer);
      await expectPrompt(prompt(page), "A newer draft is typed after Send.");
    },
  );
}
