// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import type { ClientFrame, RpcMethod } from "@otk/protocol";
import { parseWsTestFrame } from "../../support/ws-frame.ts";

/** Hold the exact outgoing write, so neither a reply nor a replica can settle it. */
export async function holdChoice(page: Page, method: RpcMethod) {
  let held: unknown;
  await page.routeWebSocket("**/api/ws", (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => {
      const frame = parseWsTestFrame<ClientFrame>(message);
      if (frame.t === "request" && frame.method === method) {
        held = frame.params;
      } else server.send(message);
    });
  });
  return () => expect.poll(() => held);
}
