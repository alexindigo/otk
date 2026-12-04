// SPDX-License-Identifier: LGPL-3.0-only

export function downloadCheckpoint(filename: string, raw: string): void {
  // Do not let Blob repair an unpaired surrogate in an opaque record.
  const utf16 = !raw.isWellFormed();
  const bytes = utf16 ? utf16Bytes(raw) : new TextEncoder().encode(raw);
  const url = URL.createObjectURL(
    new Blob([bytes], {
      type: "application/octet-stream",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = utf16 ? filename.replace(/\.bin$/, ".utf16le") : filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function utf16Bytes(raw: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(raw.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < raw.length; i++) {
    view.setUint16(i * 2, raw.charCodeAt(i), true);
  }
  return bytes;
}
