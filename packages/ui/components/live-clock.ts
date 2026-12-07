// SPDX-License-Identifier: LGPL-3.0-only
/** One shell-owned live clock, retained only by mounted live consumers. */
export interface LiveClock {
  now(): number;
  retain(): () => void;
}
