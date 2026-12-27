// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { MessageBodyDigest, MessagePage } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

interface StoredTranscript {
  items: { id: string }[];
  resume?: { position: { clock: { epoch: string; seq: number } } };
}

/** What the browser itself would find after a reload. */
async function stored(
  page: Page,
  sessionID: string,
): Promise<StoredTranscript | undefined> {
  return await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("otk.cache.v1");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise<StoredTranscript | undefined>(
        (resolve, reject) => {
          const request = db.transaction("transcripts").objectStore(
            "transcripts",
          ).getAll();
          request.onerror = () => reject(request.error);
          request.onsuccess = () =>
            resolve(request.result.find((entry) => entry.sessionID === id));
        },
      );
    } finally {
      db.close();
    }
  }, sessionID);
}

async function conversation(state: TestState, page: Page, answer: string) {
  const session = await state.product("session.create", {
    directory: state.directory,
    title: "Reload cache",
  });
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await openSession(state, page, session.id);
  await state.queue([answer]);
  await prompt(page, "Say something to keep");
  await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
  const answerID = await settledNativeReply(state, session.id, answer);
  await expect.poll(async () =>
    (await stored(page, session.id))?.items.some(({ id }) =>
      id === answerID || id.endsWith(answerID)
    )
  ).toBe(true);
  return { id: session.id, transcript };
}

function since(traffic: Awaited<ReturnType<typeof wire>>) {
  const sent = traffic.sent.length, received = traffic.received.length;
  return {
    sent: () => traffic.sent.slice(sent).map(({ frame }) => frame),
    received: () => traffic.received.slice(received),
    reads: (id: string) =>
      traffic.sent.slice(sent).map(({ frame }) => frame).filter((frame) =>
        frame.method === "session.messages" && frame.params?.sessionID === id
      ),
  };
}
const HYDRATION = ["tasks.list", "tasks.sessionsList"];

test(
  "transport.reload-paints-from-browser-storage-then-resumes-without-reading-messages",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const traffic = await wire(page);
    const answer = "This reply is already in the browser.";
    const { id, transcript } = await conversation(state, page, answer);

    const reload = since(traffic);
    let holding = false;
    traffic.hold((frame) => holding ||= frame.t === "welcome");
    await page.reload();
    // The server has not said a word yet.
    await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    await expect.poll(() => holding).toBe(true);
    expect(reload.reads(id)).toEqual([]);

    // Hold only the answer to the saved position: the active session comes first.
    traffic.release();
    traffic.hold((frame) => frame.t === "transcript.resume");
    await expect.poll(() => traffic.held.length).toBe(1);
    await expect.poll(() =>
      reload.received().some((frame) => frame.t === "inbox.snapshot")
    ).toBe(true);
    expect(
      reload.sent().filter(({ method, sessionID, params }) =>
        HYDRATION.includes(method ?? "") ||
        method === "session.messages" && (params?.sessionID ?? sessionID) !== id
      ),
    ).toEqual([]);
    traffic.release();

    const subscriptions = () =>
      reload.sent().filter((frame) =>
        frame.t === "subscribe" && frame.sessionID === id
      );
    expect(subscriptions()).toHaveLength(1);
    expect(subscriptions()[0].from).toBeTruthy();
    const resumed = reload.received().find((frame) =>
      frame.t === "transcript.resume" && frame.sessionID === id
    );
    expect(resumed?.delta).toBeTruthy();
    await expect.poll(() =>
      reload.sent().some((frame) =>
        frame.t === "view.settled" && frame.sessionID === id
      )
    ).toBe(true);

    // The resumed page is live: a new turn arrives without reading messages.
    const next = "This reply arrives after the reload.";
    await state.queue([next]);
    await prompt(page, "Continue after the reload");
    await expect(transcript.getByText(next, { exact: true })).toBeVisible();
    await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
    expect(reload.reads(id).filter(({ params }) => !params?.before)).toEqual(
      [],
    );
  },
);

test("transport.reload-receives-only-the-turn-it-missed", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState: state, page, browser }) => {
  const traffic = await wire(page);
  const answer = "Seen before leaving.";
  const { id, transcript } = await conversation(state, page, answer);
  await page.goto("about:blank");

  const missed = "Written while the page was away.";
  await state.queue([missed]);
  // Another device, with its own browser storage, continues the session.
  const other = await (await state.newContext(browser)).newPage();
  await openSession(state, other, id);
  await prompt(other, "Prompt from elsewhere");
  await settledNativeReply(state, id, missed);

  const back = since(traffic);
  await page.goto(`${state.url}/#/local/${id}`);
  await expect(transcript.getByText(missed, { exact: true })).toBeVisible();
  await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
  await expect(transcript).toHaveAttribute("aria-busy", "false");
  const delta = back.received().find((frame) =>
    frame.t === "transcript.resume" && frame.sessionID === id
  )?.delta as { events: unknown[] } | undefined;
  expect(delta?.events.length).toBeGreaterThan(0);
  expect(back.reads(id).filter(({ params }) => !params?.before)).toEqual([]);
});

test("transport.reload-after-restart-transfers-no-unchanged-body", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const traffic = await wire(page);
  const answer = "Unchanged across a server restart.";
  const { id, transcript } = await conversation(state, page, answer);
  // One read after the turn lets the browser learn each body's digest.
  await page.goto("about:blank");
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const answered = (frames: Frame[], reads: Frame[]) =>
    frames.find((frame) =>
      frame.t === "request.result" &&
      reads.some((read) => read.ref!.key === frame.ref?.key)
    )?.outcome as { ok: true; result: MessagePage } | undefined;
  const visit = async () => {
    const back = since(traffic);
    await page.goto(`${state.url}/#/local/${id}`);
    await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
    await expect.poll(() => answered(back.received(), back.reads(id)))
      .toBeTruthy();
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    return back;
  };
  await visit();
  await expect.poll(async () => (await stored(page, id))?.resume).toBeTruthy();

  await page.goto("about:blank");
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const again = await visit();
  const [read] = again.reads(id);
  const known = read.params!.known as MessageBodyDigest[];
  expect(known.length).toBeGreaterThan(0);
  const { result } = answered(again.received(), [read])!;
  expect(result.bodies!.length).toBeGreaterThan(0);
  expect(result.items).toEqual([]);
  await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
});

for (const browserStorage of ["saved", "evicted", "empty"] as const) {
  test(
    `transport.selected-session-synchronizes-before-index-and-inbox-${browserStorage}`,
    {
      tag: ["@transport", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const traffic = await wire(page);
      const answer = "Synchronized ahead of everything else.";
      const { id, transcript } = await conversation(state, page, answer);
      if (browserStorage === "empty") {
        await page.addInitScript(() => {
          indexedDB.deleteDatabase("otk.cache.v1");
        });
      }
      if (browserStorage === "evicted") {
        // Its messages lost their place in storage; its session record did not.
        await page.addInitScript(() => {
          const opening = indexedDB.open("otk.cache.v1");
          opening.onsuccess = () => {
            const clearing = opening.result.transaction(
              "transcripts",
              "readwrite",
            );
            clearing.objectStore("transcripts").clear();
            clearing.oncomplete = () => opening.result.close();
          };
        });
      }
      const reload = since(traffic);
      const late = ["index.snapshot", "inbox.snapshot", "inbox.summaries"];
      traffic.hold((frame) => late.includes(frame.t));
      await page.reload();
      if (browserStorage === "saved") {
        await expect(transcript.getByText(answer, { exact: true }))
          .toBeVisible();
        await expect(transcript).toHaveAttribute("aria-busy", "false");
      }
      await expect.poll(() =>
        reload.received().some((frame) =>
          frame.t === "transcript.resume" && frame.sessionID === id ||
          frame.t === "request.result" &&
            reload.reads(id).some((read) => read.ref!.key === frame.ref?.key)
        )
      ).toBe(true);
      // Neither the index nor the sidebar's data has reached the page.
      expect(
        traffic.held.map(({ frame }) => frame.t).includes("index.snapshot"),
      ).toBe(true);
      if (browserStorage === "saved") {
        expect(reload.reads(id).filter(({ params }) => !params?.before))
          .toEqual([]);
      }
      // The session's own record names it and makes Send work meanwhile.
      await expect(
        page.locator(
          ".otk-open-session-title, .otk-session-crumb[aria-current=page]",
        ).first(),
      ).toContainText("Reload cache");
      await expect(page).toHaveTitle(/Reload cache/);
      const early = "Answered while the index was still withheld.";
      await state.queue([early]);
      await prompt(page, "Sent before any index arrived");
      await expect(transcript.getByText(early, { exact: true })).toBeVisible();
      expect(
        traffic.held.some(({ frame }) => frame.t === "index.snapshot"),
      ).toBe(true);
      traffic.release();
      await expect(page.locator(`[data-session="${id}"]`).first())
        .toBeVisible();
      await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
    },
  );
}
