// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";

type NativeEvent = {
  type: string;
  data?: {
    sessionID?: string;
    assistantMessageID?: string;
    ordinal?: number;
    delta?: string;
  };
};

export const ownerLossEndings = [
  "session.text.ended",
  "session.step.ended",
  "session.execution.succeeded",
] as const;

/** Two independent fences on the managed Right adapter's real transport.
 * Suppressed events are never replayed, including during teardown. */
export class OwnerLossFence {
  #sessionID?: string;
  #armed = false;
  #lifetime = new AbortController();
  readonly deltas: { messageID: string; ordinal: number; text: string }[] = [];
  readonly endings: { type: string; messageID?: string }[] = [];
  readonly reads = new Set<string>();

  constructor(private readonly upstream: typeof fetch = fetch) {}

  scope(sessionID: string): void {
    assert(!this.#sessionID);
    this.#sessionID = sessionID;
  }

  arm(): void {
    assert(this.#sessionID && this.deltas.length && !this.#armed);
    assert(!this.endings.length, "Native terminal arrived before the fence");
    this.#armed = true;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const owner = `/api/session/${encodeURIComponent(this.#sessionID ?? "")}`;
    if (
      this.#sessionID && method === "GET" &&
      (path === "/api/session/active" || path === "/api/session" ||
        path === owner || path === `${owner}/message` ||
        path.startsWith(`${owner}/message/`))
    ) {
      const native = init?.signal ?? request?.signal;
      const signal = AbortSignal.any([
        this.#lifetime.signal,
        ...(native ? [native] : []),
      ]);
      // Keep ownership through the response body, not just response headers.
      // In-flight reads that straddle arm() must not leak their results either.
      if (!this.#armed) {
        try {
          const response = await this.upstream(input, { ...init, signal });
          const body = response.body ? await response.arrayBuffer() : null;
          if (!this.#armed) {
            return new Response(body, {
              status: response.status,
              statusText: response.statusText,
              headers: unencodedHeaders(response),
            });
          }
        } catch (error) {
          if (!this.#armed) throw error;
        }
      }
      this.reads.add(path);
      return await untilAborted(signal);
    }
    const response = await this.upstream(input, init);
    if (
      method !== "GET" || path !== "/api/event" ||
      !response.headers.get("content-type")?.includes("text/event-stream") ||
      !response.ok || !response.body
    ) return response;
    return new Response(fenceEventStream(response.body, this.#withhold), {
      status: response.status,
      statusText: response.statusText,
      headers: unencodedHeaders(response),
    });
  };

  #withhold = (event: NativeEvent): boolean => {
    const data = event?.data;
    if (!data || !this.#sessionID || data.sessionID !== this.#sessionID) {
      return false;
    }
    const { assistantMessageID: messageID, ordinal, delta } = data;
    if ((ownerLossEndings as readonly string[]).includes(event.type)) {
      this.endings.push({ type: event.type, messageID });
    }
    if (this.#armed) return true;
    if (
      event.type === "session.text.delta" && typeof messageID === "string" &&
      typeof ordinal === "number" && typeof delta === "string"
    ) this.deltas.push({ messageID, ordinal, text: delta });
    return false;
  };

  close(): void {
    this.#lifetime.abort();
  }
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    }
  });
}

function unencodedHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return headers;
}

/** Preserve original frames and comments, including split UTF-8 and CRLF.
 * Piping ties all reads and cancellation to the adapter's body lifetime. */
function fenceEventStream(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  withhold: (event: NativeEvent) => boolean,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let pending = "";
  return body.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TransformStream<string, string>({
      transform(chunk, controller) {
        pending += chunk;
        let boundary: RegExpExecArray | null;
        while ((boundary = /(?:\r?\n){2}/.exec(pending))) {
          const end = boundary.index + boundary[0].length;
          const frame = pending.slice(0, end);
          pending = pending.slice(end);
          const data = frame.split(/\r?\n/).filter((line) =>
            line.startsWith("data:")
          ).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
          if (!data || !withhold(JSON.parse(data))) controller.enqueue(frame);
        }
      },
    }),
  ).pipeThrough(new TextEncoderStream());
}
