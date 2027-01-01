// SPDX-License-Identifier: LGPL-3.0-only
// Plan decision 3 (2.255): every session read goes through the Session
// Directory. A supervised session native does not have is read at most once
// per page, refused as missing, and never retried by a recovery timer.
import type { Page } from "@playwright/test";
import type { InboxBulk, RequestRef, ServerFrame } from "@otk/protocol";
import { transformFixtureInbox } from "../../../support/inbox-bulk.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "transport-page" });

function acknowledgementRef({ clientID, window, key, id, origin }: RequestRef) {
  return JSON.stringify([clientID, window, key, id, origin]);
}

/** Count `session.messages` per session and record each reply's code, while
 * the inbox snapshot keeps supervising `stale` IDs native never had. */
async function superviseStale(page: Page, stale: string[]) {
  const reads = new Map<string, number>();
  const codes = new Map<string, Array<string | undefined>>();
  const refs = new Map<string, string>();
  const acknowledged = new Map<string, RequestRef>();
  let retryms = 0;
  await page.routeWebSocket("**/ws", (browser) => {
    const server = browser.connectToServer();
    const acknowledgements = new Map<string, string>();
    const transform = transformFixtureInbox(
      function injectStale(frame): InboxBulk {
        if (frame.t !== "inbox.snapshot") return frame;
        const entities = { ...frame.inbox.entities };
        for (const id of stale) {
          entities[`session:${id}`] = {
            kind: "session",
            id,
            state: "finished",
            previous: "working",
            counts: { working: 0, finished: 1, unseen: 1, blocked: 0 },
          };
        }
        return { ...frame, inbox: { ...frame.inbox, entities } };
      },
    );
    browser.onMessage((data) => {
      const frame = parseWsTestFrame<Frame & { ref?: RequestRef }>(data);
      const sessionID = frame.method === "session.messages"
        ? frame.params?.sessionID as string | undefined
        : undefined;
      if (sessionID && frame.ref) {
        reads.set(sessionID, (reads.get(sessionID) ?? 0) + 1);
        refs.set(frame.ref.key, sessionID);
      }
      if (
        frame.t === "request" && frame.method === "sessions.acknowledgeMissing"
      ) {
        const id = frame.params?.sessionID;
        if (id && stale.includes(id) && frame.ref) {
          acknowledgements.set(acknowledgementRef(frame.ref), id);
        }
      }
      server.send(data);
    });
    server.onMessage((data) => {
      const frame = parseWsTestFrame<ServerFrame>(data);
      if (frame.t === "welcome") retryms = frame.messages.retryms;
      if (
        frame.t === "request.result" && frame.outcome.ok &&
        frame.outcome.result === true
      ) {
        const id = acknowledgements.get(acknowledgementRef(frame.ref));
        if (id) acknowledged.set(id, frame.ref);
      }
      if (frame.t === "request.result" || frame.t === "request.rejected") {
        const sessionID = refs.get(frame.ref.key);
        if (sessionID) {
          codes.set(sessionID, [
            ...codes.get(sessionID) ?? [],
            frame.t === "request.rejected"
              ? frame.error.code
              : frame.outcome.ok
              ? undefined
              : frame.outcome.error.code,
          ]);
        }
      }
      const next = frame.t === "inbox.entities" && frame.baseline
        ? {
          ...frame,
          entities: {
            ...(frame.entities ?? {}),
            ...Object.fromEntries(
              stale.map((id) => [
                `session:${id}`,
                {
                  kind: "session" as const,
                  id,
                  state: "finished" as const,
                  previous: "working" as const,
                  counts: { working: 0, finished: 1, unseen: 1, blocked: 0 },
                },
              ]),
            ),
          },
        }
        : transform(frame);
      browser.send(next === frame ? data : JSON.stringify(next));
    });
    browser.onClose(() => server.close());
    server.onClose(() => browser.close());
  });
  return {
    reads,
    codes,
    acknowledged,
    retryms: () => retryms,
    clear() {
      reads.clear();
      codes.clear();
      refs.clear();
    },
  };
}

test("messages.stale-supervised-sessions-are-read-once-and-never-recovered", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const parent = await seed(state, "Review helpers");
  const helpers = [];
  for (let number = 1; number <= 6; number++) {
    helpers.push(await seed(state, `Helper ${number}`, parent.nativeID));
  }
  const deleted = helpers.slice(0, 2);
  for (const helper of deleted) {
    await state.native(`/session/${helper.id}`, "DELETE");
  }
  // IDs of the right shape that native never had.
  const stale = helpers.slice(2, 5).map(({ id }) =>
    id.replace(/.{5}$/, "98765")
  );
  const capture = await superviseStale(page, stale);
  await state.product("prefs.set", { key: "notify.toast", value: true });
  await page.clock.install();
  const notifications = page.getByRole("region", { name: "Notifications" });
  const failures = notifications.locator(".otk-toast").filter({
    hasText: "Loading messages failed",
  });
  try {
    for (const phase of ["open", "reload"]) {
      await test.step(phase, async () => {
        capture.clear();
        if (phase === "open") await openSession(state, page, parent.id);
        else await page.reload();
        await expect.poll(() =>
          stale.every((id) => (capture.codes.get(id) ?? []).length > 0)
        ).toBe(true);
        // Well past the recovery timer: nothing reads a refused session.
        await page.clock.runFor(capture.retryms() * 3);
        for (const id of stale) {
          expect.soft(capture.reads.get(id), id).toBe(1);
          expect.soft(capture.codes.get(id), id).toEqual(["session.missing"]);
        }
        // An accepted deletion is never read.
        for (const { id } of deleted) {
          expect.soft(capture.reads.get(id) ?? 0, id).toBe(0);
        }
        if (phase === "open") {
          // One cause, one notice naming what it affects.
          await expect(failures).toHaveCount(1);
          // The place names the count; unnamed sessions add no sentence.
          await expect(failures).toContainText("3 sessions");
          await expect(failures).not.toContainText("Affects");
          // The reason agrees with the count; no repeat line restates it.
          await expect(failures).toContainText(
            "Those sessions are no longer available.",
          );
          await expect(failures).not.toContainText("identical failures");
          // Details adds what the card does not show: each diagnostic ID.
          await failures.getByRole("button", { name: "Details" }).click();
          await expect(page.locator(".otk-toast-details")).toContainText(
            "Diagnostic IDs:",
          );
          await page.keyboard.press("Escape");
          await failures.getByRole("button", { name: /dismiss/i }).click();
          await expect(failures).toHaveCount(0);
          // Reload tests the stored dismissal, not interruption of its writes.
          await expect.poll(() =>
            stale.filter((id) => !capture.acknowledged.has(id))
          ).toEqual([]);
        } else {
          // The dismissal is stored on the cause: the same refusals after a
          // reload do not announce again.
          await page.clock.runFor(capture.retryms());
          await expect(failures).toHaveCount(0);
        }
      });
    }
  } finally {
    await info.attach("session-reads", {
      body: JSON.stringify(
        {
          reads: [...capture.reads],
          codes: [...capture.codes],
          acknowledged: [...capture.acknowledged],
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
  }
});
