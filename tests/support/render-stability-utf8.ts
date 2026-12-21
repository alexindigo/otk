// SPDX-License-Identifier: LGPL-3.0-only
/** Split every multibyte sequence, without forwarding incomplete code points. */
export function appendUtf8(
  text: string,
  append: (delta: string) => void,
): void {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let i = 0; i < bytes.length; i++) {
    const delta = decoder.decode(bytes.subarray(i, i + 1), { stream: true });
    if (delta) append(delta);
  }
  const tail = decoder.decode();
  if (tail) append(tail);
}
