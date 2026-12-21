// SPDX-License-Identifier: LGPL-3.0-only

/** RFC 4251 length-prefixed fields, parsed without allocating from a wire length. */
export class SshReader {
  #offset = 0;
  constructor(readonly bytes: Uint8Array) {}
  get remaining(): number {
    return this.bytes.length - this.#offset;
  }
  take(length: number): Uint8Array {
    if (length < 0 || length > this.remaining) {
      throw new Error("Truncated SSH field");
    }
    const start = this.#offset;
    this.#offset += length;
    return this.bytes.subarray(start, this.#offset);
  }
  uint32(): number {
    const field = this.take(4);
    return new DataView(field.buffer, field.byteOffset, 4).getUint32(0);
  }
  string(): Uint8Array {
    return this.take(this.uint32());
  }
  finish(): void {
    if (this.remaining) throw new Error("Trailing SSH data");
  }
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function uint32(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error("Invalid SSH uint32");
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

export function sshString(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(uint32(bytes.length), bytes);
}

/** Preserve a leading BOM; it is not a legitimate part of a protocol name. */
export const sshText = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
