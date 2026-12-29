// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../support/prompt.ts";
import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import { catalogDeliveryPart, deliverBehind } from "./catalog-delivery.ts";
import type { TestState } from "./test-state.ts";
import { observeTranscript } from "./transcript-publication.ts";
import type { LoadChunk, ShellLayout } from "@otk/protocol";
import {
  type InboxFragment,
  reassembleInbox,
} from "../../support/inbox-bulk.ts";
import { parseWsTestFrame } from "../../support/ws-frame.ts";

export interface Frame {
  t: string;
  method?: string;
  ref?: { key: string };
  params?: { sessionID?: string; [key: string]: unknown };
  sessionID?: string;
  [key: string]: unknown;
}

/** Observe and delay real frames; release preserves their original bytes/order. */
export async function wire(
  page: Page,
  outgoing: (frame: Frame) => Frame = (frame) => frame,
) {
  const sent: { frame: Frame; time: number }[] = [], received: Frame[] = [];
  const requests = new Map<string, Frame>();
  const sockets: WebSocketRoute[] = [];
  const held: { frame: Frame; request?: Frame; deliver(): void }[] = [];
  let predicate = (_frame: Frame, _request?: Frame) => false;
  let catalogKinds: readonly string[] = [];
  let opened = 0, closed = 0;
  await page.routeWebSocket("**/ws", (socket) => {
    let didClose = false;
    sockets.push(socket);
    opened++;
    const server = socket.connectToServer();
    const reassemble = reassembleInbox();
    socket.onMessage((message) => {
      const frame = parseWsTestFrame<Frame>(message);
      sent.push({ frame, time: performance.now() });
      if (frame.t === "request") requests.set(frame.ref!.key, frame);
      server.send(JSON.stringify(outgoing(frame)));
    });
    server.onMessage((message) => {
      const packet = parseWsTestFrame<Frame>(message);
      let frame: Frame | undefined = packet;
      if (packet.t === "inbox.fragment") {
        const logical = reassemble(packet as InboxFragment);
        frame = logical && { ...logical };
      }
      // Only the completing original fragment can stand in for a held frame.
      // Earlier packets must reach the browser so it can return their credits.
      if (!frame) {
        socket.send(message);
        return;
      }
      received.push(frame);
      const key = frame.t === "load.chunk"
        ? (frame.request as LoadChunk["request"]).key
        : frame.ref?.key;
      const request = key === undefined ? undefined : requests.get(key);
      const deliver = () => socket.send(message);
      const part = catalogDeliveryPart(frame, request, catalogKinds);
      if (part === "reply" && deliverBehind(held, deliver)) return;
      if (part || predicate(frame, request)) {
        held.push({ frame, request, deliver });
      } else deliver();
    });
    socket.onClose(() => {
      if (didClose) return;
      didClose = true;
      closed++;
      server.close();
    });
    server.onClose(() => {
      if (!didClose) socket.close();
    });
  });
  return {
    sent,
    received,
    held,
    connections: () => ({ opened, closed }),
    hold(check: typeof predicate) {
      predicate = check;
    },
    /** Hold the whole delivery of these catalog kinds: "this list hasn't arrived
     * yet". The socket is first in, first out, so the reply to a demand never
     * overtakes the chunks it reports; `held` lists the chunks. To lose a
     * value instead, drop its chunks and let the reply pass. */
    holdCatalog(...kinds: string[]) {
      catalogKinds = kinds;
    },
    release() {
      predicate = () => false;
      catalogKinds = [];
      for (const frame of held.splice(0)) frame.deliver();
    },
    close() {
      sockets.at(-1)!.close();
    },
    fault(frame: Frame) {
      sockets.at(-1)!.send(JSON.stringify(frame));
    },
  };
}
export async function openSession(
  state: TestState,
  page: Page,
  id: string,
  layout?: Pick<ShellLayout, "leftCollapsed" | "rightCollapsed">,
) {
  await observeTranscript(page.context());
  await state.product("layout.patch", {
    leftCollapsed: false,
    rightCollapsed: false,
    rightView: "sessions",
    ...layout,
  });
  if (!page.url().startsWith(state.url)) {
    await page.goto(`${state.url}/#/local/${id}`);
  } else {
    const sessions = page.getByRole("tab", { name: "Sessions", exact: true });
    await expect(sessions).toHaveAttribute("aria-selected", "true");
    // Messages are ready before the session list. Without this wait a listed
    // session looks absent, and the project click below adds a history entry.
    if (page.url().includes("#/local/")) {
      await expect(page.locator("[data-session]").first()).toBeAttached();
    }
    if (!await page.locator(`[data-session="${id}"]`).count()) {
      const session = await state.product("session.get", { sessionID: id });
      await page.locator(
        `[data-server=local][data-project=${
          JSON.stringify(session.directory)
        }] .otk-project-open`,
      )
        .click();
    }
    await page.locator(`[data-session="${id}"]`).click();
  }
  await expect(page).toHaveURL(new RegExp(`${id}$`));
  await expect(promptBox(page)).toBeAttached();
  await expect(page.getByRole("region", { name: "Transcript", exact: true }))
    .toHaveAttribute("aria-busy", "false");
}
/** Elapsed contract, never a readiness sleep: continuously inspect until the boundary. */
export async function throughDuration(
  ms: number,
  inspect: () => Promise<void>,
) {
  const start = performance.now();
  let failure: unknown;
  await expect.poll(async () => {
    try {
      await inspect();
    } catch (error) {
      failure = error;
    }
    return failure ? ms : performance.now() - start;
  }, { timeout: ms + 10_000, intervals: [100, 250, 500] })
    .toBeGreaterThanOrEqual(ms);
  if (failure) throw failure;
  return performance.now() - start;
}
