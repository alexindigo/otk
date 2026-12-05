// SPDX-License-Identifier: LGPL-3.0-only

/** The native scene always verifies Work log and captures its collapsed rail.
 * The legacy scene uses Work log only when there is no answer article. */
export function checksAnsweredQuestionInWorkLog(
  native: boolean,
  hasAnswer: boolean,
): boolean {
  return native || !hasAnswer;
}
