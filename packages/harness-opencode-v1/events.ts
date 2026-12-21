// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Envelope } from "./types.ts";
import { envelopeType } from "./envelope.ts";
export async function consumeEvents(
  response: Response,
  bytes: () => void,
  event: (envelope: Envelope, textLength: number) => void | Promise<void>,
  accept?: (type: string) => boolean,
  failed: (error: unknown) => void = () => {},
  ended?: (failure?: { error: unknown }) => void,
  live?: { signal: AbortSignal; drained(): void },
): Promise<void> {
  if (!response.body) throw new Error("SSE body missing");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  // Observe closure while a handler is suspended. Clean EOF can occur before
  // the parser handles the final chunk; only the caller knows when to abort.
  void reader.closed.then(
    () => ended?.(),
    (error) => ended?.({ error }),
  );
  let cancellation: Promise<void> | undefined;
  const cancel = () => cancellation ??= reader.cancel().catch(() => {});
  live?.signal.addEventListener("abort", cancel, { once: true });
  if (live?.signal.aborted) void cancel();
  let fragments: string[] = [], data: string[] = [], skipLF = false;
  async function line(text: string): Promise<void> {
    if (text === "") {
      if (data.length) {
        const raw = data.join("\n");
        data = [];
        try {
          if (accept) {
            const type = envelopeType(raw);
            if (type !== undefined && !accept(type)) return;
          }
          await event(parseJson(raw) as Envelope, raw.length);
        } catch (error) {
          failed(error);
        }
      }
    } else if (text.startsWith("data:")) {
      data.push(text.slice(5).replace(/^ /, ""));
    }
  }
  async function chunk(text: string): Promise<void> {
    if (!text) return;
    let start = 0;
    if (skipLF) {
      if (text[0] === "\n") start = 1;
      skipLF = false;
    }
    // Scan new bytes once. Repeatedly concatenating/re-scanning an incomplete
    // multi-megabyte SSE line makes allocations quadratic in its length.
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch !== "\r" && ch !== "\n") continue;
      fragments.push(text.slice(start, i));
      const complete = fragments.join("");
      fragments = [];
      await line(complete);
      if (live?.signal.aborted) return;
      if (ch === "\r") {
        if (text[i + 1] === "\n") i++;
        else if (i === text.length - 1) skipLF = true;
      }
      start = i + 1;
    }
    if (start < text.length) fragments.push(text.slice(start));
  }
  try {
    while (!live?.signal.aborted) {
      const pending = reader.read();
      if (live) {
        let settled = false;
        void pending.then(() => settled = true, () => settled = true);
        // An existing buffered chunk settles before this checkpoint. A pending
        // pull asks dispatch to flush, but parsing can resume during its write.
        await Promise.resolve();
        if (!settled && !live.signal.aborted) live.drained();
      }
      const received = await pending;
      if (received.done) break;
      bytes();
      await chunk(decoder.decode(received.value, { stream: true }));
    }
  } finally {
    live?.signal.removeEventListener("abort", cancel);
    await cancel();
    reader.releaseLock();
  }
}
