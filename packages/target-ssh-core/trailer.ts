// SPDX-License-Identifier: LGPL-3.0-only
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Maximum byte length of a single `\nOTK-EXIT:<nonce>:<code>:<signal>\n` trailer. */
const MAX_TRAILER_BYTES = 128;

export type ExitTrailerResult =
  | { readonly found: true; readonly code: number; readonly signal?: string }
  | { readonly found: false };

/** Generate a cryptographically random 128-bit lowercase hex job nonce. */
export function createJobNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function indexOfBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  from = 0,
): number {
  const limit = haystack.byteLength - needle.byteLength;
  outer: for (let i = from; i <= limit; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** Return the length of the longest suffix of `buf` that is a proper prefix of `marker`. */
function longestPrefixSuffix(buf: Uint8Array, marker: Uint8Array): number {
  const maxLen = Math.min(buf.byteLength, marker.byteLength - 1);
  for (let len = maxLen; len > 0; len--) {
    let matches = true;
    const start = buf.byteLength - len;
    for (let i = 0; i < len; i++) {
      if (buf[start + i] !== marker[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return len;
  }
  return 0;
}

/** Parse a trailing `\nOTK-EXIT:<nonce>:<code>:<signal>` marker at the end of a string. */
export function parseExitTrailer(
  text: string,
  nonce: string,
): { readonly before: string; readonly trailer: ExitTrailerResult } {
  const prefix = `\nOTK-EXIT:${nonce}:`;
  const idx = text.lastIndexOf(prefix);
  if (idx < 0) return { before: text, trailer: { found: false } };
  const tail = text.slice(idx + prefix.length);
  const match = /^(\d{1,5}):([A-Za-z0-9]*)\r?\n?$/.exec(tail);
  if (!match) return { before: text, trailer: { found: false } };
  const code = Number(match[1]);
  if (!Number.isInteger(code) || code < 0 || code > 255) {
    return { before: text, trailer: { found: false } };
  }
  const signal = match[2] || undefined;
  return {
    before: text.slice(0, idx),
    trailer: { found: true, code, ...(signal ? { signal } : {}) },
  };
}

/** Streaming stderr filter that strips `\nOTK-EXIT:<nonce>:<code>:<signal>\n`
 *  across arbitrary chunk boundaries without ever leaking the trailer bytes. */
export class StderrTrailerFilter {
  readonly #nonce: string;
  readonly #marker: Uint8Array;
  #pending = new Uint8Array(0);

  constructor(nonce: string) {
    this.#nonce = nonce;
    this.#marker = textEncoder.encode(`\nOTK-EXIT:${nonce}:`);
  }

  /** Feed an incoming stderr chunk and return any bytes guaranteed not to be
   *  part of the final exit trailer. */
  push(chunk: Uint8Array): Uint8Array | undefined {
    if (chunk.byteLength === 0) return undefined;
    const combined = concatBytes(this.#pending, chunk);

    // Find the last occurrence of the full marker in `combined`.
    let lastIdx = -1;
    let searchFrom = 0;
    while (true) {
      const idx = indexOfBytes(combined, this.#marker, searchFrom);
      if (idx < 0) break;
      lastIdx = idx;
      searchFrom = idx + 1;
    }

    if (lastIdx >= 0) {
      // Keep the suffix starting at `lastIdx` ONLY if it could still be the
      // final trailer (<= MAX_TRAILER_BYTES); otherwise bound memory by
      // emitting everything except any trailing partial prefix of `#marker`.
      const tailLen = combined.byteLength - lastIdx;
      if (tailLen <= MAX_TRAILER_BYTES) {
        const safe = lastIdx > 0 ? combined.slice(0, lastIdx) : undefined;
        this.#pending = combined.slice(lastIdx);
        return safe;
      }
      // The marker at `lastIdx` has too many bytes after it to be the EOF trailer.
      const keep = longestPrefixSuffix(combined, this.#marker);
      const cut = combined.byteLength - keep;
      const safe = cut > 0 ? combined.slice(0, cut) : undefined;
      this.#pending = keep > 0 ? combined.slice(cut) : new Uint8Array(0);
      return safe;
    }

    const keep = longestPrefixSuffix(combined, this.#marker);
    const cut = combined.byteLength - keep;
    const safe = cut > 0 ? combined.slice(0, cut) : undefined;
    this.#pending = keep > 0 ? combined.slice(cut) : new Uint8Array(0);
    return safe;
  }

  /** Finalize at EOF: strip a valid trailing exit marker and return any
   *  remaining real stderr bytes plus the parsed trailer result. */
  flush(): {
    readonly remainder?: Uint8Array;
    readonly trailer: ExitTrailerResult;
  } {
    const buf = this.#pending;
    this.#pending = new Uint8Array(0);
    if (buf.byteLength === 0) {
      return { trailer: { found: false } };
    }

    // Locate the last full marker in the retained tail buffer.
    let lastIdx = -1;
    let searchFrom = 0;
    while (true) {
      const idx = indexOfBytes(buf, this.#marker, searchFrom);
      if (idx < 0) break;
      lastIdx = idx;
      searchFrom = idx + 1;
    }

    if (lastIdx < 0) {
      return { remainder: buf, trailer: { found: false } };
    }

    const candidate = textDecoder.decode(buf.subarray(lastIdx));
    const parsed = parseExitTrailer(candidate, this.#nonce);
    if (!parsed.trailer.found) {
      return { remainder: buf, trailer: { found: false } };
    }
    const remainder = lastIdx > 0 ? buf.slice(0, lastIdx) : undefined;
    return {
      ...(remainder ? { remainder } : {}),
      trailer: parsed.trailer,
    };
  }
}
