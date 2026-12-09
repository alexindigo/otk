// SPDX-License-Identifier: LGPL-3.0-only
import { maxPeerMessage } from "@otk/protocol";
import {
  peerAddress,
  type PeerStream,
  type PeerTransport,
} from "./transport.ts";

export const peerWebSocketPath = "/api/peer";

function webSocketStream(socket: WebSocket): PeerStream {
  const waiting: string[] = [];
  let bytes = 0;
  let reader: ((value: string | undefined) => void) | undefined;
  let finished = false;
  const lifetime = new AbortController();

  function end() {
    finished = true;
    waiting.length = 0;
    bytes = 0;
    reader?.(undefined);
    reader = undefined;
    lifetime.abort();
  }

  function close() {
    end();
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }

  function received(event: MessageEvent) {
    if (finished) return;
    const text: unknown = event.data;
    if (typeof text !== "string" || bytes + text.length > maxPeerMessage) {
      close();
    } else if (reader) {
      const complete = reader;
      reader = undefined;
      complete(text);
    } else {
      waiting.push(text);
      bytes += text.length;
    }
  }

  socket.addEventListener("message", received);
  socket.addEventListener("close", end, { once: true });
  socket.addEventListener("error", close, { once: true });
  return {
    closed: lifetime.signal,
    receive() {
      if (finished) return Promise.resolve(undefined);
      if (waiting.length) {
        const text = waiting.shift()!;
        bytes -= text.length;
        return Promise.resolve(text);
      }
      return new Promise(function wait(resolve) {
        reader = resolve;
      });
    },
    send(text) {
      if (socket.readyState !== WebSocket.OPEN || finished) {
        throw new Error("Peer link disconnected");
      }
      if (socket.bufferedAmount + text.length > maxPeerMessage) {
        close();
        throw new Error("Peer link send buffer is full");
      }
      socket.send(text);
    },
    close,
  };
}

export class WebSocketPeerTransport implements PeerTransport {
  #incoming?: (stream: PeerStream) => void;

  dial(address: string, signal: AbortSignal): Promise<PeerStream> {
    signal.throwIfAborted();
    const socket = new WebSocket(
      `ws://${peerAddress(address)}${peerWebSocketPath}`,
    );
    return new Promise(function opening(resolve, reject) {
      function unlisten() {
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);
        signal.removeEventListener("abort", failed);
      }
      function opened() {
        unlisten();
        resolve(webSocketStream(socket));
      }
      function failed() {
        unlisten();
        if (socket.readyState < WebSocket.CLOSING) socket.close();
        reject(
          signal.aborted
            ? signal.reason
            : new Error("Could not reach signing peer"),
        );
      }
      socket.addEventListener("open", opened);
      socket.addEventListener("error", failed);
      socket.addEventListener("close", failed);
      signal.addEventListener("abort", failed, { once: true });
    });
  }

  accept(handler: (stream: PeerStream) => void): () => void {
    this.#incoming = handler;
    const revoke = () => {
      if (this.#incoming === handler) this.#incoming = undefined;
    };
    return revoke;
  }

  upgrade(request: Request): Response {
    const receive = this.#incoming;
    if (!receive) return new Response(null, { status: 404 });
    // Browser pages cannot bypass browser admission through this LAN-only route.
    if (request.headers.has("Origin")) {
      return new Response(null, { status: 403 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 426 });
    }
    const { socket, response } = Deno.upgradeWebSocket(request, {
      idleTimeout: 0,
    });
    const opened = () => {
      if (this.#incoming === receive) receive(webSocketStream(socket));
      else socket.close();
    };
    socket.addEventListener("open", opened, { once: true });
    return response;
  }
}
