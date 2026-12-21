// SPDX-License-Identifier: LGPL-3.0-only
/** Per-file native limit. Aggregate limits are supplied by the environment. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Exact decoded size for a validated, padded base64 attachment. */
export function uploadSize(base64: string): number {
  return base64.length / 4 * 3 -
    (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}
