// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { ClientFrame, ServerFrame } from "@otk/protocol";
import { parseWsTestFrame } from "../../support/ws-frame.ts";

/** The sweep joins these receipts without routing or resending every frame. */
export function themePublications(page: Page) {
  const sent: Extract<ClientFrame, { t: "request" }>[] = [];
  const received: Extract<ServerFrame, { t: "prefs" | "request.result" }>[] =
    [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/api/ws")) return;
    socket.on("framesent", ({ payload }) => {
      const frame = parseWsTestFrame<ClientFrame>(payload);
      if (
        frame.t === "request" &&
        (frame.method === "layout.location" || frame.method === "sessions.seen")
      ) sent.push(frame);
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = parseWsTestFrame<ServerFrame>(payload);
      if (frame.t === "prefs" || frame.t === "request.result") {
        received.push(frame);
      }
    });
  });
  return { sent, received };
}
