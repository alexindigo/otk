// SPDX-License-Identifier: LGPL-3.0-only

/** Rejects values that are not safe integers at or above `minimum`. */
export function boundedInteger(value: number, name: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`Invalid ${name}`);
  }
}
