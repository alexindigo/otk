// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { parseWsTestFrame } from "../../support/ws-frame.ts";

export interface ScaleFrame {
  socket: number;
  direction: "sent" | "received";
  at: number;
  frame: {
    t: string;
    method: string;
    ref?: { key: string; window: string };
    refs?: { key: string; window: string }[];
    outcome?: { ok: boolean };
    params?: {
      directory?: string;
      query?: string;
      sessionID?: string;
      before?: string;
      kinds?: string[];
      intent?: string;
      files?: true;
    };
  };
}
/** Passive capture keeps large population streams on their native transport. */
export function scaleWire(page: Page, observe?: (frame: ScaleFrame) => void) {
  const frames: ScaleFrame[] = [];
  let next = 0;
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
    const id = ++next;
    const record = (
      direction: ScaleFrame["direction"],
      payload: string | Buffer,
    ) => {
      const event = {
        socket: id,
        direction,
        at: performance.now(),
        frame: parseWsTestFrame<ScaleFrame["frame"]>(payload),
      };
      frames.push(event);
      observe?.(event);
    };
    socket.on("framesent", ({ payload }) => record("sent", payload));
    socket.on("framereceived", ({ payload }) => record("received", payload));
    socket.on("close", () => {
      frames.push({
        socket: id,
        direction: "received",
        at: performance.now(),
        frame: { t: "socket.closed", method: "" },
      });
    });
  });
  return frames;
}

/** Reload custody requires observing close even when the document is gone. */
export async function forwardedScaleWire(page: Page) {
  const frames: ScaleFrame[] = [];
  let next = 0;
  await page.routeWebSocket("**/ws", (client) => {
    const socket = ++next, server = client.connectToServer();
    let closed = false;
    const record = (
      direction: ScaleFrame["direction"],
      payload: string | Buffer,
    ) => {
      frames.push({
        socket,
        direction,
        at: performance.now(),
        frame: parseWsTestFrame<ScaleFrame["frame"]>(payload),
      });
    };
    const close = () => {
      if (closed) return false;
      closed = true;
      frames.push({
        socket,
        direction: "received",
        at: performance.now(),
        frame: { t: "socket.closed", method: "" },
      });
      return true;
    };
    client.onMessage((payload) => {
      record("sent", payload);
      server.send(payload);
    });
    server.onMessage((payload) => {
      record("received", payload);
      client.send(payload);
    });
    client.onClose((code, reason) => {
      if (close()) server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      if (close()) client.close({ code, reason });
    });
  });
  return frames;
}
export function scaleGenerations(frames: ScaleFrame[]) {
  const sockets = new Map<
    number,
    {
      hellos: number;
      welcomes: number;
      requests: {
        method: string;
        directory: unknown;
        kinds?: string[];
        intent?: string;
        files?: true;
      }[];
    }
  >();
  for (const event of frames) {
    let generation = sockets.get(event.socket);
    if (!generation) {
      generation = { hellos: 0, welcomes: 0, requests: [] };
      sockets.set(event.socket, generation);
    }
    const frame = event.frame;
    if (event.direction === "sent" && frame.t === "hello") generation.hellos++;
    if (event.direction === "received" && frame.t === "welcome") {
      generation.welcomes++;
    }
    if (
      event.direction === "sent" && frame.t === "request" &&
      /^(catalogs\.|agents\.list|models\.list|commands\.list|resources\.list|find\.files|frecency\.list)/
        .test(frame.method)
    ) {
      generation.requests.push({
        method: frame.method,
        directory: frame.params?.directory,
        kinds: frame.params?.kinds,
        intent: frame.params?.intent,
        files: frame.params?.files,
      });
    }
  }
  return [...sockets.values()].filter((g) =>
    g.hellos || g.welcomes || g.requests.length
  );
}
