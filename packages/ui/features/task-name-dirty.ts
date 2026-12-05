// SPDX-License-Identifier: LGPL-3.0-only
export function taskNameDirty(
  current: string,
  initial: string,
  pending: string | undefined,
): boolean {
  return current !== initial && current !== pending;
}
