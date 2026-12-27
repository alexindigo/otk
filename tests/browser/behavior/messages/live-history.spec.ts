// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { Message, MessagePolicy } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  revealAcquired,
  scrollTranscript,
  sessionStatus,
  settledNativeReply,
  showSessions,
} from "../../pages/transcript.ts";

test.use({ profile: "messages-temperature" });

const earlier = (index: number) => `Retained earlier prompt ${index}`;
const finalReply = "The folded turn is complete.";

async function seedEarlier(state: TestState) {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Live history beyond a folded turn",
    messages: Array.from({ length: 80 }, (_, index) => ({
      parts: [{ type: "text", text: earlier(index) }],
    })),
  });
  const rows = await state.native<{ info: { id: string } }[]>(
    `/session/${session.id}/message`,
  );
  return { ...session, first: rows[0].info.id, last: rows.at(-1)!.info.id };
}

async function foldedTurn(state: TestState, id: string, tools: number) {
  // Native prompts bypass the composer's permission choice. This fixture owns
  // its harmless shell calls and needs them completed before opening history.
  await state.product("permission.auto", { sessionID: id, enabled: true });
  for (let index = 0; index < tools; index++) {
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "bash",
        input: { command: "true", description: `Folded history step ${index}` },
      },
    });
  }
  await state.queue([finalReply]);
  await state.native(`/session/${id}/prompt_async`, "POST", {
    agent: "build",
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: "Complete the folded history turn" }],
  });
  const terminalID = await settledNativeReply(state, id, finalReply);
  const rows = await state.native<{ info: { role: string } }[]>(
    `/session/${id}/message`,
  );
  expect(rows.filter(({ info }) => info.role === "assistant").length)
    .toBeGreaterThanOrEqual(tools + 1);
  return terminalID;
}

async function revealFoldedReply(page: Page, terminalID: string) {
  await revealAcquired(page, `[data-message=${JSON.stringify(terminalID)}]`);
}

async function revealEarlier(page: Page, messageID: string, index: number) {
  const text = earlier(index);
  const selector = `[data-message=${JSON.stringify(messageID)}]`;
  await revealAcquired(page, selector);
  await expect(page.locator(".otk-messages").getByText(text, { exact: true }))
    .toBeVisible();
}

test("messages.live-history-refill-on-open-guard", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120_000);
  const session = await seedEarlier(state);
  const other = await state.native<{ id: string }>("/session", "POST", {
    title: "Background history while work completes",
    messages: [{
      parts: [{ type: "text", text: "Waiting for background work" }],
    }],
  });
  await openSession(state, page, other.id);
  // Exceed both the 30-row reserve and the 50-row held window without adding
  // visible height: one completed Work log owns all of these raw rows. Let
  // these arrive in an already running tab, not before the tab exists.
  await foldedTurn(state, session.id, 65);
  await openSession(state, page, session.id);
  const pane = page.locator(".otk-messages");
  await expect(pane).toContainText(finalReply);
  // No wheel, key, click or forced scroll has been sent to this viewport.
  try {
    await expect.poll(() =>
      pane.evaluate((pane) => pane.scrollHeight > pane.clientHeight)
    ).toBe(true);
  } finally {
    const path = info.outputPath("folded-newest-turn.png");
    await page.screenshot({ path, fullPage: true });
    await info.attach("folded-newest-turn", { path, contentType: "image/png" });
    await info.attach("folded-newest-geometry", {
      body: JSON.stringify(
        await pane.evaluate((pane) => ({
          scrollTop: pane.scrollTop,
          scrollHeight: pane.scrollHeight,
          clientHeight: pane.clientHeight,
          count: document.querySelector(".otk-message-flow")?.getAttribute(
            "data-message-count",
          ),
          text: pane.textContent,
        })),
      ),
      contentType: "application/json",
    });
  }
  await revealEarlier(page, session.last, 79);
});

async function withFrames<T>(page: Page, run: () => Promise<T>): Promise<T> {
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
}

test("messages.live-history-reported-open-turn-switch-return", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(150_000);
  const session = await seedEarlier(state);
  const other = await state.controller.call<{ id: string }>("nativeRequest", {
    lease: state.lease.lease,
    path: "/session",
    method: "POST",
    project: "secondary",
    body: {
      title: "Other project during the warm return",
      messages: [{ parts: [{ type: "text", text: "Other project prompt" }] }],
    },
  });
  const capture = await wire(page);
  let documents = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents++;
  });
  // (r) 1: the tab already owns substantial earlier history.
  await openSession(state, page, session.id);
  await page.locator("[data-panel-view=timeline]").click();
  const pane = page.locator(".otk-messages");
  const count = () =>
    page.locator(".otk-message-flow").getAttribute("data-message-count")
      .then(Number);
  while (await count() < 40) {
    const before = await count();
    await page.getByRole("button", {
      name: "Load earlier prompts",
      exact: true,
    }).click();
    await expect.poll(count).toBeGreaterThan(before);
  }
  await scrollTranscript(page, true);
  // (r) 2: the folded turn arrives while this same tab stays selected.
  const terminalID = await foldedTurn(state, session.id, 25);
  await revealFoldedReply(page, terminalID);
  await expect(pane).toContainText(finalReply);
  await showSessions(page);
  await sessionStatus(page, session.id, "idle");
  await expect.poll(async () => {
    const { inbox } = await state.product("inbox.get", {});
    return Object.values(inbox.entities ?? {}).find((entity) =>
      entity.kind === "session" && entity.id === session.id
    )?.counts.unseen ?? 0;
  }).toBe(0);
  const loaded = await count();
  expect(loaded).toBeGreaterThanOrEqual(40 + 25);
  const policy = capture.received.find(({ t }) => t === "welcome")!
    .messages as MessagePolicy;
  // Only the switch journey needs controlled cooling time. Let native live
  // publication and normal viewport settlement finish before pausing frames.
  const epoch = new Date();
  await page.clock.install({ time: epoch });
  await page.clock.pauseAt(new Date(epoch.getTime() + 1000));
  await withFrames(page, async () => {
    // (r) 3: keep genuine read results and streamed bodies off the browser.
    capture.hold((frame, request) =>
      request?.method === "session.messages" &&
        request.params?.sessionID === session.id ||
      frame.t === "load.chunk" &&
        (frame.load as { scope?: { sessionID?: string } }).scope?.sessionID ===
          session.id
    );
    try {
      // (r) 4: the paused browser clock advances only bounded frame pairs,
      // not a coolms jump; native/provider I/O still runs on real time.
      const leftAt = await page.evaluate(() => Date.now());
      const beforeDocuments = documents;
      // Same-document hash navigation selects the real session route without
      // the generic helper toggling an already-selected row closed on return.
      await page.goto(`${state.url}/#/local/${other.id}`);
      await expect(pane).toContainText("Other project prompt");
      await page.goto(`${state.url}/#/local/${session.id}`);
      await expect(pane).toBeVisible();
      expect(
        documents,
        "switching preserves this browser document and its tab state",
      )
        .toBe(beforeDocuments);
      // (r) 5: capture the returned view before scrolling or releasing reads.
      const path = info.outputPath("reported-return-held.png");
      await page.screenshot({ path, fullPage: true });
      await info.attach("reported-return-held", {
        path,
        contentType: "image/png",
      });
      await info.attach("reported-return-held-state", {
        body: JSON.stringify({
          loaded,
          coolms: policy.coolms,
          elapsedBrowserMs: await page.evaluate(
            (leftAt) => Date.now() - leftAt,
            leftAt,
          ),
          held: capture.held.length,
          returned: await pane.evaluate((pane) => ({
            count: Number(
              pane.querySelector(".otk-message-flow")?.getAttribute(
                "data-message-count",
              ),
            ),
            firstRow: pane.querySelector("[data-message]")?.getAttribute(
              "data-message",
            ),
            scrollTop: pane.scrollTop,
            scrollHeight: pane.scrollHeight,
            clientHeight: pane.clientHeight,
            text: pane.textContent,
          })),
        }),
        contentType: "application/json",
      });
      await expect(pane).toContainText(earlier(79));
      expect(await count(), "step 5: returning loses no loaded row")
        .toBeGreaterThanOrEqual(loaded);
      expect(
        await pane.evaluate((pane) => pane.scrollHeight > pane.clientHeight),
      )
        .toBe(true);
      await revealEarlier(page, session.last, 79);
      // (r) 6: genuine responses may confirm, never erase, retained history.
      capture.release();
      await expect(
        page.getByRole("region", { name: "Transcript", exact: true }),
      )
        .toHaveAttribute("aria-busy", "false");
      expect(await count()).toBeGreaterThanOrEqual(loaded);
      await revealEarlier(page, session.last, 79);
    } finally {
      capture.release();
    }
  });
});

test("messages.live-history-keeps-loaded-turns-past-cooling", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const session = await seedEarlier(state);
  await foldedTurn(state, session.id, 25);
  const other = await state.controller.call<{ id: string }>("nativeRequest", {
    lease: state.lease.lease,
    path: "/session",
    method: "POST",
    project: "secondary",
    body: {
      title: "Another project while history stays open",
      messages: [{ parts: [{ type: "text", text: "Other project prompt" }] }],
    },
  });
  const capture = await wire(page);
  await page.clock.install();
  await openSession(state, page, session.id);
  await page.locator("[data-panel-view=timeline]").click();
  const flow = page.locator(".otk-message-flow");
  const count = () => flow.getAttribute("data-message-count").then(Number);
  while (
    !await page.evaluate((id) =>
      (globalThis as typeof globalThis & {
        transcriptPublication: Map<string, Message>;
      }).transcriptPublication.get(id)?.parts.length, session.first)
  ) {
    const before = await count();
    await page.getByRole("button", {
      name: "Load earlier prompts",
      exact: true,
    })
      .click();
    await expect.poll(count).toBeGreaterThan(before);
  }
  await revealEarlier(page, session.first, 0);
  await scrollTranscript(page, true);
  const reads = () =>
    capture.sent.filter(({ frame }) =>
      frame.method === "session.messages" &&
      frame.params?.sessionID === session.id
    ).length;
  const before = reads();
  const policy = capture.received.find(({ t }) => t === "welcome")!
    .messages as MessagePolicy;
  await openSession(state, page, other.id);
  await expect(page.locator(".otk-messages")).toContainText(
    "Other project prompt",
  );
  await page.clock.fastForward(policy.coolms + 1);
  await openSession(state, page, session.id);
  expect(reads(), "returning to an opened tab does not reacquire its history")
    .toBe(before);
  await revealEarlier(page, session.first, 0);
  expect(reads(), "the oldest loaded prompt is reachable without a page read")
    .toBe(before);
});

test("messages.live-history-opened-offscreen-deletion-releases-body", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }) => {
  const promptText =
    "Delete this opened history while another project is shown";
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Opened history deleted by another client",
    messages: [{ parts: [{ type: "text", text: promptText }] }],
  });
  const other = await state.controller.call<{ id: string }>("nativeRequest", {
    lease: state.lease.lease,
    path: "/session",
    method: "POST",
    project: "secondary",
    body: {
      title: "Other project during deletion",
      messages: [{ parts: [{ type: "text", text: "Away during deletion" }] }],
    },
  });
  const capture = await wire(page);
  await openSession(state, page, session.id);
  await expect(page.locator(".otk-messages")).toContainText(promptText);
  await expect.poll(() =>
    capture.sent.some(({ frame }) =>
      frame.t === "subscribe" && frame.sessionID === session.id
    )
  ).toBe(true);
  await openSession(state, page, other.id);
  await expect(page.locator(".otk-messages")).toContainText(
    "Away during deletion",
  );
  // The target is neither selected nor listed. Only its opened-body lifetime
  // can keep the index entry needed to observe another client's deletion.
  await expect.poll(() => {
    const view = capture.sent.filter(({ frame }) => frame.t === "view")
      .at(-1)?.frame;
    return view?.selected === other.id &&
      !(view.rows as string[] | undefined)?.includes(session.id);
  }).toBe(true);
  const before = capture.sent.length;
  await state.native(`/session/${session.id}`, "DELETE");
  await expect.poll(() =>
    capture.sent.slice(before).some(({ frame }) =>
      frame.t === "unsubscribe" && frame.sessionID === session.id
    )
  ).toBe(true);
  // A deleted target cannot use openSession's live-session lookup. Returning
  // through its real route must show the deleted state, never the held body.
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(page.locator(".otk-deleted-session")).toBeVisible();
  await expect(page.locator(".otk-deleted-session")).toContainText(
    "Opened history deleted by another client",
  );
  await expect(
    page.locator(".otk-messages").getByText(promptText, { exact: true }),
  )
    .toHaveCount(0);
});

async function cachedTurnItems(page: Page, id: string): Promise<Message[]> {
  return await page.evaluate(
    (id) =>
      new Promise<Message[]>((resolve, reject) => {
        const request = indexedDB.open("otk.cache.v1");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction("transcripts", "readonly");
          const entries = transaction.objectStore("transcripts").getAll();
          entries.onerror = () => reject(entries.error);
          entries.onsuccess = () => {
            const entry = entries.result.find((entry) =>
              entry.sessionID === id
            );
            resolve(entry?.items ?? []);
          };
          transaction.oncomplete = () => db.close();
        };
      }),
    id,
  );
}

async function cachedTurnReady(page: Page, id: string) {
  const text = JSON.stringify(await cachedTurnItems(page, id));
  return text.includes(earlier(79)) && text.includes(finalReply);
}

test("messages.live-history-reload-cache-paint-guard", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const session = await seedEarlier(state);
  const capture = await wire(page);
  await openSession(state, page, session.id);
  // Live events extend a previously cached history window. Keeping this turn
  // within 50 rows tests reload separately from slice 4's cache sizing change.
  await foldedTurn(state, session.id, 12);
  await expect(page.locator(".otk-messages")).toContainText(finalReply);
  await expect.poll(() => cachedTurnReady(page, session.id)).toBe(true);
  const cached = await cachedTurnItems(page, session.id);
  const first = cached.findIndex((message) =>
    message.role === "user" &&
    JSON.stringify(message.parts).includes("Complete the folded history turn")
  );
  expect(first, "cached window contains the whole newest turn")
    .toBeGreaterThanOrEqual(0);
  expect(cached.length - first, "newest folded turn has 25+ raw protocol rows")
    .toBeGreaterThanOrEqual(25);
  // The server confirms the saved copy, or answers with a page.
  capture.hold((frame, request) =>
    frame.t === "transcript.resume" && frame.sessionID === session.id ||
    request?.method === "session.messages" &&
      request.params?.sessionID === session.id
  );
  try {
    await page.reload();
    await expect.poll(() => capture.held.length).toBeGreaterThan(0);
    await revealEarlier(page, session.last, 79);
    const delivered = capture.held.length;
    expect(delivered, "live page and held preview have not reached the browser")
      .toBeGreaterThan(0);
    capture.release();
    await expect.poll(() =>
      page.evaluate((answer) => {
        const { transcriptPublication } = globalThis as typeof globalThis & {
          transcriptPublication: Map<string, Message>;
        };
        return [...transcriptPublication.values()].some((message) =>
          message.parts.some((part) =>
            part.kind === "text" && JSON.stringify(part.blocks).includes(answer)
          )
        );
      }, finalReply)
    ).toBe(true);
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toHaveAttribute("aria-busy", "false");
    await revealEarlier(page, session.last, 79);
  } finally {
    capture.release();
  }
});
