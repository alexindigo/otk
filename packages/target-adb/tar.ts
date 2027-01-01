// SPDX-License-Identifier: LGPL-3.0-only
import { hasAdbControlCharacters, invalidAdb } from "./config.ts";

function tarPath(path: string): void {
  if (
    path.startsWith("/") || path.split("/").includes("..") ||
    hasAdbControlCharacters(path)
  ) {
    invalidAdb("Unsafe tar path");
  }
}

/** Validate each header before forwarding it. Links and special files cannot escape staging. */
export function validateAdbTar(): TransformStream<Uint8Array, Uint8Array> {
  let buffer: Uint8Array = new Uint8Array();
  let remaining = 0;
  let pax = false;
  let paxBytes: Uint8Array[] = [];
  let paxSize = 0;
  let pendingPath: string | undefined;
  function text(bytes: Uint8Array) {
    return new TextDecoder().decode(bytes).replace(/\0.*$/s, "");
  }
  return new TransformStream({
    transform(chunk, controller) {
      const joined = new Uint8Array(buffer.length + chunk.length);
      joined.set(buffer);
      joined.set(chunk, buffer.length);
      buffer = joined;
      while (buffer.length >= 512) {
        const block = buffer.slice(0, 512);
        buffer = buffer.slice(512);
        if (remaining > 0) {
          remaining -= 512;
          if (pax) {
            paxBytes.push(block);
            if (remaining === 0) {
              const bytes = new Uint8Array(paxBytes.length * 512);
              paxBytes.forEach((b, i) => bytes.set(b, i * 512));
              const payload = bytes.subarray(0, paxSize);
              let offset = 0;
              while (offset < payload.length) {
                const space = payload.indexOf(32, offset);
                const length = Number(text(payload.subarray(offset, space)));
                if (
                  space < 0 || !Number.isSafeInteger(length) ||
                  length <= space - offset ||
                  offset + length > payload.length
                ) invalidAdb("Invalid tar metadata");
                const record = text(
                  payload.subarray(space + 1, offset + length - 1),
                );
                const eq = record.indexOf("=");
                const key = record.slice(0, eq), value = record.slice(eq + 1);
                if (key === "path") {
                  if (pendingPath !== undefined) {
                    invalidAdb("Duplicate tar PAX path");
                  }
                  tarPath(value);
                  pendingPath = value;
                } else if (
                  !["mtime", "atime", "ctime", "uid", "gid", "uname", "gname"]
                    .includes(key)
                ) {
                  invalidAdb("Unsupported tar metadata");
                }
                offset += length;
              }
              paxBytes.forEach((b) => controller.enqueue(b));
              paxBytes = [];
            }
          } else controller.enqueue(block);
          continue;
        }
        if (block.every((b) => b === 0)) {
          controller.enqueue(block);
          continue;
        }
        tarPath(text(block.subarray(0, 100)));
        tarPath(text(block.subarray(345, 500)));
        if (block.subarray(157, 257).some((byte) => byte !== 0)) {
          invalidAdb("Tar link targets are not allowed");
        }
        const type = block[156];
        if (type === 120) pendingPath = undefined;
        if (![0, 48, 53, 120].includes(type)) {
          invalidAdb("Tar links and special files are not allowed");
        }
        const sizeText = text(block.subarray(124, 136)).trim();
        if (!/^[0-7]+$/.test(sizeText)) invalidAdb("Invalid tar size");
        const size = parseInt(sizeText, 8);
        if (!Number.isSafeInteger(size)) invalidAdb("Invalid tar size");
        const name = text(block.subarray(0, 100));
        const prefix = text(block.subarray(345, 500));
        const fullPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
        if (
          (type === 53 ||
            ((type === 0 || type === 48) && fullPath.endsWith("/"))) &&
          size !== 0
        ) invalidAdb("Tar directories cannot have payload");
        if (type !== 120) pendingPath = undefined;
        remaining = Math.ceil(size / 512) * 512;
        pax = type === 120;
        paxSize = size;
        if (pax && (size === 0 || size > 65536)) {
          invalidAdb("Invalid tar metadata size");
        }
        controller.enqueue(block);
      }
    },
    flush() {
      if (remaining || buffer.length) invalidAdb("Truncated tar archive");
    },
  });
}
