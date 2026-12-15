// SPDX-License-Identifier: LGPL-3.0-only
const alphabet =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let last = 0n;

/** Native IDs encode a six-byte time/counter followed by fourteen base62 characters. */
export function ascendingID(prefix: string): string {
  const next = BigInt(Date.now()) * 0x1000n + 1n;
  last = next > last ? next : last + 1n;
  const time = BigInt.asUintN(48, last).toString(16).padStart(12, "0");
  const suffix = Array.from(
    crypto.getRandomValues(new Uint8Array(14)),
    (byte) => alphabet[byte % 62],
  ).join("");
  return `${prefix}_${time}${suffix}`;
}
