// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import { MAX_UPLOAD_BYTES, type PromptPart } from "@otk/protocol";
import { RequestFailure } from "@otk/client";
export async function upload(
  file: File,
  name = file.name || "attachment",
): Promise<Extract<PromptPart, { source: "upload" }>> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new RequestFailure({
      code: "attachment.upload-size",
      retry: "new-intent",
      diagnosticID: randomID(),
    });
  }
  const data = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < data.length; i += 8192) {
    binary += String.fromCharCode(...data.subarray(i, i + 8192));
  }
  return {
    kind: "file",
    source: "upload",
    name,
    mime: file.type || "application/octet-stream",
    dataBase64: btoa(binary),
  };
}
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function isPathShapedText(value: string): boolean {
  if (!value || value.length > 512 || hasControlChar(value)) {
    return false;
  }
  if (/[?!,;:]$/.test(value)) return false;
  if (/[\\/]/.test(value)) {
    return !/\s[\\/]\s/.test(value) && !/[.!?]\s/.test(value);
  }
  if (/\s/.test(value)) return false;
  return /[^.]\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/.test(value) ||
    /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

export function serverPath(text: string): string | undefined {
  const value = text.trim().replace(/^['"]|['"]$/g, "");
  if (!value || /[\n\r]/.test(value) || /^https?:/.test(value)) return;
  if (value.startsWith("file://")) {
    try {
      new URL(value);
      return value;
    } catch {
      return;
    }
  }
  return isPathShapedText(value) ? value : undefined;
}
