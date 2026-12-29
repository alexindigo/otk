// SPDX-License-Identifier: LGPL-3.0-only
import { gunzipSync } from "node:zlib";
import type { Page, WebSocketRoute } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

function decodeMessage(message: string | Buffer): string {
  if (typeof message === "string") return message;
  // Gzip magic bytes 1f 8b when #636 binary gzip WebSocket framing is active.
  if (message.length >= 2 && message[0] === 0x1f && message[1] === 0x8b) {
    return gunzipSync(message).toString("utf8");
  }
  return message.toString("utf8");
}

interface WireFrame {
  t: string;
  method?: string;
  ref?: { key: string };
  request?: { key: string };
  params?: { sessionID?: string; [key: string]: unknown };
  sessionID?: string;
  clock?: { epoch: string; seq: number };
  messages?: { retryms?: number; [key: string]: unknown };
  outcome?: {
    ok?: boolean;
    result?: {
      from?: { epoch: string; seq: number };
      clock?: { epoch: string; seq: number };
      [key: string]: unknown;
    };
  };
  data?: {
    kind?: string;
    page?: {
      from?: { epoch: string; seq: number };
      clock?: { epoch: string; seq: number };
      [key: string]: unknown;
    };
  };
  [key: string]: unknown;
}

async function interceptNewer(page: Page, retryms = 50) {
  const sockets: WebSocketRoute[] = [];
  const requests = new Map<string, WireFrame>();
  const requestCounts = new Map<string, number>();
  const lastClock = new Map<string, { epoch: string; seq: number }>();
  const held: Array<{ sessionID: string; deliver(): void }> = [];
  let holdSession: string | undefined;
  let lagSession: string | undefined;
  let dropLiveSession: string | undefined;
  let lagCapSeq = 0;

  await page.routeWebSocket("**/ws", (socket) => {
    sockets.push(socket);
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const text = decodeMessage(message);
      const frame = JSON.parse(text) as WireFrame;
      if (frame.t === "request" && frame.ref?.key) {
        requests.set(frame.ref.key, frame);
        if (frame.method === "session.messages" && frame.params?.sessionID) {
          const sid = frame.params.sessionID;
          requestCounts.set(sid, (requestCounts.get(sid) ?? 0) + 1);
        }
      }
      server.send(text);
    });
    server.onMessage((message) => {
      const raw = decodeMessage(message);
      const frame = JSON.parse(raw) as WireFrame;
      let out = raw;
      if (frame.t === "welcome" && frame.messages) {
        frame.messages = { ...frame.messages, retryms };
        out = JSON.stringify(frame);
      }
      const key = frame.t === "load.chunk"
        ? frame.request?.key
        : frame.ref?.key;
      const req = key ? requests.get(key) : undefined;
      const isMessages = req?.method === "session.messages";
      const sid = req?.params?.sessionID;

      const recordClock = (
        sessionID: string | undefined,
        clock?: { epoch: string; seq: number },
      ) => {
        if (!sessionID || !clock) return;
        const prev = lastClock.get(sessionID);
        if (!prev || prev.epoch !== clock.epoch || clock.seq > prev.seq) {
          lastClock.set(sessionID, { ...clock });
        }
      };

      if (
        isMessages && sid && frame.t === "load.chunk" &&
        frame.data?.kind === "message-page" && frame.data.page?.clock
      ) {
        recordClock(sid, frame.data.page.clock);
        if (sid === lagSession) {
          const seq = Math.min(frame.data.page.clock.seq, lagCapSeq);
          frame.data.page.clock = { ...frame.data.page.clock, seq };
          if (frame.data.page.from) {
            frame.data.page.from = {
              ...frame.data.page.from,
              seq: Math.min(frame.data.page.from.seq, seq),
            };
          }
          out = JSON.stringify(frame);
        }
      } else if (
        isMessages && sid && frame.t === "request.result" &&
        frame.outcome?.ok && frame.outcome.result?.clock
      ) {
        recordClock(sid, frame.outcome.result.clock);
        if (sid === lagSession) {
          const seq = Math.min(frame.outcome.result.clock.seq, lagCapSeq);
          frame.outcome.result.clock = { ...frame.outcome.result.clock, seq };
          if (frame.outcome.result.from) {
            frame.outcome.result.from = {
              ...frame.outcome.result.from,
              seq: Math.min(frame.outcome.result.from.seq, seq),
            };
          }
          out = JSON.stringify(frame);
        }
      } else if (
        frame.t === "content" && frame.sessionID && frame.clock
      ) {
        if (frame.sessionID === dropLiveSession) return;
        recordClock(frame.sessionID, frame.clock);
      } else if (
        frame.t === "content.head" && frame.sessionID === dropLiveSession
      ) {
        return;
      }

      const deliver = () => socket.send(out);
      if (
        isMessages && sid && sid === holdSession &&
        (frame.t === "request.result" ||
          (frame.t === "load.chunk" && frame.data?.kind === "message-page" &&
            !!frame.data.page))
      ) {
        held.push({ sessionID: sid, deliver });
        return;
      }
      deliver();
    });
    socket.onClose(() => server.close());
    server.onClose(() => socket.close());
  });

  return {
    clockFor: (id: string) => lastClock.get(id),
    requestCount: (id: string) => requestCounts.get(id) ?? 0,
    hold(id?: string) {
      holdSession = id;
    },
    release() {
      holdSession = undefined;
      for (const item of held.splice(0)) item.deliver();
    },
    heldCount: () => held.length,
    lag(id: string | undefined, maxSeq = 0) {
      lagSession = id;
      lagCapSeq = maxSeq;
    },
    dropLive(id?: string) {
      dropLiveSession = id;
    },
    injectHead(
      sessionID: string,
      clock: { epoch: string; seq: number },
      messageID?: string,
    ) {
      sockets.at(-1)!.send(JSON.stringify({
        t: "content.head",
        sessionID,
        clock,
        ...(messageID ? { messageID } : {}),
        updatedAt: Date.now(),
      }));
    },
  };
}

test(
  "messages.newer-tail-loading-turns-into-retry-and-loads",
  { tag: ["@messages", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const wire = await interceptNewer(page, 50);
    const session = await state.product("session.create", {
      directory: state.directory,
      title: "Newer messages tail",
    });
    await openSession(state, page, session.id);
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });

    await state.queue(["First settled reply"]);
    await prompt(page, "Say hello");
    await expect(transcript.getByText("First settled reply", { exact: true }))
      .toBeVisible();
    await settledNativeReply(state, session.id, "First settled reply");

    // Block live frames before reading the delivered clock so trailing turn-1
    // updates cannot overtake the injected head before Retry is clicked.
    wire.dropLive(session.id);
    const baseClock = wire.clockFor(session.id);
    expect(baseClock).toBeTruthy();

    // 1. Hold catch-up read -> "Loading newer messages..." shows while reading.
    wire.hold(session.id);
    wire.lag(session.id, baseClock!.seq);
    wire.injectHead(session.id, {
      epoch: baseClock!.epoch,
      seq: baseClock!.seq + 1,
    }, "msg_future_1");
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeVisible();
    await expect.poll(() => wire.heldCount()).toBeGreaterThan(0);

    // 2. Release lagged replies -> backoff hits cap -> turns into Retry line.
    wire.release();
    await expect(
      transcript.getByText("Newer messages didn't load", { exact: true }),
    ).toBeVisible();
    const retryButton = transcript.getByRole("button", {
      name: "Retry",
      exact: true,
    });
    await expect(retryButton).toBeVisible();
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeHidden();

    // Always verify phone width (390px): Retry itself is visible with no "..."
    // overflow menu, full label is unclipped (scrollWidth <= clientWidth) and
    // never overlaps Retry, including at the largest text size (150%).
    const captureDir = process.env.OTK_CAPTURE_NEWER_RETRY_DIR;
    const moreActions = transcript.getByRole("button", {
      name: "More actions",
      exact: true,
    });
    const labelEl = transcript.getByText("Newer messages didn't load", {
      exact: true,
    });
    const assertReadableLayout = async () => {
      await expect(labelEl).toBeVisible();
      await expect(retryButton).toBeVisible();
      await expect(moreActions).toHaveCount(0);
      const metrics = await labelEl.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        text: el.textContent,
      }));
      expect(metrics.text).toBe("Newer messages didn't load");
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      const labelBox = await labelEl.boundingBox();
      const retryBox = await retryButton.boundingBox();
      expect(labelBox).toBeTruthy();
      expect(retryBox).toBeTruthy();
      expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(
        retryBox!.x + 1,
      );
    };
    const setTextSize = async (size: "100" | "150", expectedScale: string) => {
      await page.evaluate((value) => {
        localStorage.setItem("otk.textSize", value);
        globalThis.dispatchEvent(
          new StorageEvent("storage", {
            key: "otk.textSize",
            newValue: value,
            storageArea: localStorage,
          }),
        );
      }, size);
      await expect.poll(() =>
        page.locator("html").evaluate((root) =>
          getComputedStyle(root).getPropertyValue("--otk-scale").trim()
        )
      ).toBe(expectedScale);
    };
    if (captureDir) {
      const variants: Array<{
        name: string;
        theme: "otk-light" | "otk-dark";
        scheme: "light" | "dark";
        viewport: { width: number; height: number };
        phone: boolean;
      }> = [
        {
          name: "desktop-light",
          theme: "otk-light",
          scheme: "light",
          viewport: { width: 1280, height: 800 },
          phone: false,
        },
        {
          name: "desktop-dark",
          theme: "otk-dark",
          scheme: "dark",
          viewport: { width: 1280, height: 800 },
          phone: false,
        },
        {
          name: "phone-light",
          theme: "otk-light",
          scheme: "light",
          viewport: { width: 390, height: 844 },
          phone: true,
        },
        {
          name: "phone-dark",
          theme: "otk-dark",
          scheme: "dark",
          viewport: { width: 390, height: 844 },
          phone: true,
        },
      ];
      for (const variant of variants) {
        await page.setViewportSize(variant.viewport);
        await state.product("layout.patch", {
          leftCollapsed: variant.phone,
          rightCollapsed: variant.phone,
          rightView: "sessions",
        });
        await state.product("prefs.set", {
          key: "theme",
          value: variant.theme,
        });
        await page.emulateMedia({ colorScheme: variant.scheme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          variant.theme,
        );
        await assertReadableLayout();
        await page.screenshot({
          path: `${captureDir}/${variant.name}.png`,
          fullPage: false,
        });
      }
    } else {
      await page.setViewportSize({ width: 390, height: 844 });
      await state.product("layout.patch", {
        leftCollapsed: true,
        rightCollapsed: true,
        rightView: "sessions",
      });
      await assertReadableLayout();
    }

    // Verify 390px phone layout again at the largest text size (150%): wraps cleanly,
    // never clips, never overlaps Retry.
    await setTextSize("150", "1.5");
    await assertReadableLayout();
    await setTextSize("100", "1");

    // 3. Still at 390px phone width: live updates remain blocked while the
    //    server produces "Recovered reply"; click Retry unconditionally, verify
    //    the click starts the read, then let delivery through and verify the
    //    line goes away.
    await state.queue(["Recovered reply"]);
    await state.product("session.prompt", {
      sessionID: session.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Second prompt" }],
    });
    await settledNativeReply(state, session.id, "Recovered reply");

    await expect(retryButton).toBeVisible();
    wire.lag(undefined);
    wire.hold(session.id);
    const requestsBeforeRetry = wire.requestCount(session.id);
    await retryButton.click();
    await expect.poll(() => wire.requestCount(session.id)).toBeGreaterThan(
      requestsBeforeRetry,
    );
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeVisible();
    await expect.poll(() => wire.heldCount()).toBeGreaterThan(0);

    wire.dropLive(undefined);
    wire.release();
    await expect(transcript.getByText("Recovered reply", { exact: true }))
      .toBeVisible();
    await expect(
      transcript.getByText("Newer messages didn't load", { exact: true }),
    ).toBeHidden();
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 800 });
    await state.product("layout.patch", {
      leftCollapsed: false,
      rightCollapsed: false,
      rightView: "sessions",
    });
  },
);

test(
  "messages.newer-tail-quiet-queued-switch-and-reload-settle",
  { tag: ["@messages", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const wire = await interceptNewer(page, 50);
    const a = await state.product("session.create", {
      directory: state.directory,
      title: "Session A",
    });
    const b = await state.product("session.create", {
      directory: state.directory,
      title: "Session B",
    });
    await openSession(state, page, a.id);
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });

    await state.queue(["Alpha initial"]);
    await prompt(page, "Start alpha");
    await expect(transcript.getByText("Alpha initial", { exact: true }))
      .toBeVisible();
    await settledNativeReply(state, a.id, "Alpha initial");

    const aClock = wire.clockFor(a.id);
    expect(aClock).toBeTruthy();

    // 1. Quiet session receiving a head for a queued/absent message at the current clock settles immediately.
    wire.injectHead(a.id, {
      epoch: aClock!.epoch,
      seq: aClock!.seq,
    }, "msg_queued_absent");
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeHidden();
    await expect(
      transcript.getByText("Newer messages didn't load", { exact: true }),
    ).toBeHidden();

    // 2. Switch away to B, receive background head for A, switch back to A -> shows while reading then settles.
    await openSession(state, page, b.id);
    await state.queue(["Beta initial"]);
    await prompt(page, "Start beta");
    await expect(transcript.getByText("Beta initial", { exact: true }))
      .toBeVisible();

    await state.queue(["Alpha background reply"]);
    await state.product("session.prompt", {
      sessionID: a.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Background prompt for alpha" }],
    });
    await settledNativeReply(state, a.id, "Alpha background reply");

    wire.hold(a.id);
    await openSession(state, page, a.id);
    // Release any held catch-up read and confirm A settles cleanly.
    wire.release();
    await expect(
      transcript.getByText("Alpha background reply", { exact: true }),
    ).toBeVisible();
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeHidden();
    await expect(
      transcript.getByText("Newer messages didn't load", { exact: true }),
    ).toBeHidden();

    // 3. Reload on A -> settles cleanly without leaving newer-message loading standing.
    await page.reload();
    await expect(
      transcript.getByText("Alpha background reply", { exact: true }),
    ).toBeVisible();
    await expect(
      transcript.getByText("Loading newer messages...", { exact: true }),
    ).toBeHidden();
    await expect(
      transcript.getByText("Newer messages didn't load", { exact: true }),
    ).toBeHidden();
  },
);
