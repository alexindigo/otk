// SPDX-License-Identifier: LGPL-3.0-only
export interface ProseRecord<T> {
  readonly index: number;
  readonly value: T;
}

/** Source-order slots survive an append or a reparse of the open suffix.
 * The parser can change a slot's kind, not the identity of earlier slots. */
export function retainProseRecords<T>(
  values: readonly T[],
  previous: readonly ProseRecord<T>[] = [],
): readonly ProseRecord<T>[] {
  if (
    values.length === previous.length &&
    values.every((value, index) => Object.is(value, previous[index].value))
  ) return previous;
  return values.map((value, index) => {
    const old = previous[index];
    return old && (Object.is(value, old.value) ||
        JSON.stringify(value) === JSON.stringify(old.value))
      ? old
      : { index, value };
  });
}
