// SPDX-License-Identifier: LGPL-3.0-only

/** Identify a native file without treating its modification clock as a replacement. */
export function nativeFileIdentity(file: string): string {
  const stat = Deno.statSync(file);
  return `${stat.dev}:${stat.ino}:${stat.birthtime?.getTime() ?? ""}`;
}
