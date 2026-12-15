// SPDX-License-Identifier: LGPL-3.0-only

/** Only the API major is meaningful for the V2 compatibility diagnostic. */
export function isOpencodeV2Version(version: unknown): boolean {
  return typeof version === "string" &&
    /^2\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version);
}
