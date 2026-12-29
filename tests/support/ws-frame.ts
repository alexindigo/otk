// SPDX-License-Identifier: LGPL-3.0-only
import { gunzipSync } from "node:zlib";

const utf8Decoder = new TextDecoder();

/** Decode a WebSocket test payload (plain UTF-8 text or binary gzip frame). */
export function decodeWsTestPayload(
  payload: string | ArrayBuffer | ArrayBufferView,
): string {
  if (typeof payload === "string") return payload;
  const bytes = payload instanceof ArrayBuffer
    ? new Uint8Array(payload)
    : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return utf8Decoder.decode(gunzipSync(bytes));
  }
  return utf8Decoder.decode(bytes);
}

/** Decode and JSON-parse a WebSocket test frame (plain UTF-8 or binary gzip). */
// deno-lint-ignore no-explicit-any
export function parseWsTestFrame<T = any>(
  payload: string | ArrayBuffer | ArrayBufferView,
): T {
  return JSON.parse(decodeWsTestPayload(payload)) as T;
}

/**
 * Browser-safe WebSocket payload decoder. Self-contained so it can be
 * serialized into Playwright init scripts via `browserWsDecodeHelperSource`.
 */
export function decodeBrowserWsPayload(
  data: unknown,
): string | Promise<string> {
  if (typeof data === "string") return data;
  const decodeBytes = (bytes: Uint8Array): string | Promise<string> => {
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(
        new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip")),
      ).text();
    }
    return new TextDecoder().decode(bytes);
  };
  if (
    data instanceof ArrayBuffer ||
    Object.prototype.toString.call(data) === "[object ArrayBuffer]"
  ) {
    return decodeBytes(new Uint8Array(data as ArrayBuffer));
  }
  if (ArrayBuffer.isView(data)) {
    return decodeBytes(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (typeof Blob === "function" && data instanceof Blob) {
    return data.arrayBuffer().then((buffer) =>
      decodeBytes(new Uint8Array(buffer))
    );
  }
  throw new TypeError("Unsupported WebSocket frame payload");
}

/**
 * Subscribe to WebSocket `message` events in strict FIFO order across plain text
 * and asynchronously inflated gzip binary frames.
 */
export function listenWsMessages(
  socket: EventTarget,
  onRaw: (raw: string) => void,
  decode: (data: unknown) => string | Promise<string> = decodeBrowserWsPayload,
): void {
  let chain: Promise<void> | undefined;
  socket.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data;
    if (typeof data === "string" && !chain) {
      onRaw(data);
      return;
    }
    const previous = chain ? chain.catch(() => {}) : Promise.resolve();
    const next = previous
      .then(async () => {
        onRaw(await decode(data));
      })
      .finally(() => {
        if (chain === next) chain = undefined;
      });
    chain = next;
  });
}

/** JS source defining `decodeBrowserWsPayload` and `listenWsMessages` for init scripts. */
export function browserWsDecodeHelperSource(): string {
  return `${decodeBrowserWsPayload.toString()}\n${listenWsMessages.toString()}`;
}

/** Wrap a browser init script callback with the shared gzip-aware WS helpers. */
export function createBrowserWsScript(
  body: (
    listen: (socket: EventTarget, onRaw: (raw: string) => void) => void,
    decode: (data: unknown) => string | Promise<string>,
  ) => void,
): () => void {
  return new Function(
    `${browserWsDecodeHelperSource()}\nreturn (${body.toString()})(listenWsMessages, decodeBrowserWsPayload);`,
  ) as () => void;
}
