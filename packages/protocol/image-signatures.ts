// SPDX-License-Identifier: LGPL-3.0-only
import type { InlineImageType } from "./local-files.ts";

export function hasImageBytes(
  bytes: Uint8Array,
  text: string,
  offset = 0,
): boolean {
  return [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0));
}

export function rasterType(bytes: Uint8Array): InlineImageType | undefined {
  if (hasImageBytes(bytes, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (hasImageBytes(bytes, "\xff\xd8\xff")) return "image/jpeg";
  if (hasImageBytes(bytes, "GIF87a") || hasImageBytes(bytes, "GIF89a")) {
    return "image/gif";
  }
  if (hasImageBytes(bytes, "RIFF") && hasImageBytes(bytes, "WEBP", 8)) {
    return "image/webp";
  }
}
