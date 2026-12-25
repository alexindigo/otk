// SPDX-License-Identifier: LGPL-3.0-only
export function verifyGateStatic(input: number): number {
  const unusedForLint = 1;
  const wrongType: number = "not a number";
  return input + wrongType;
}
