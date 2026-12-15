// SPDX-License-Identifier: LGPL-3.0-only

/** Reuse equal records even after a reordering, and reuse an equal sequence.
 * Producers supply unique keys and must not mutate previously published rows. */
export function reconcileKeyed<T, K>(
  previous: T[] | undefined,
  next: T[],
  key: (value: T) => K,
  equal?: (before: T, after: T) => boolean,
): T[];
export function reconcileKeyed<T, K>(
  previous: readonly T[] | undefined,
  next: readonly T[],
  key: (value: T) => K,
  equal?: (before: T, after: T) => boolean,
): readonly T[];
export function reconcileKeyed<T, K>(
  previous: readonly T[] | undefined,
  next: readonly T[],
  key: (value: T) => K,
  equal: (before: T, after: T) => boolean = equalRecordContent,
): readonly T[] {
  if (!previous || previous === next) return next;
  let old: Map<K, T> | undefined;
  let same = previous.length === next.length;
  const rows = next.map((value, index) => {
    const id = key(value);
    const found = index < previous.length && key(previous[index]) === id
      ? previous[index]
      : (old ??= new Map(previous.map((row) => [key(row), row]))).get(id);
    const row = found !== undefined && equal(found, value) ? found : value;
    same &&= row === previous[index];
    return row;
  });
  return same ? previous : rows;
}

/** Compare immutable projection data, not functions or opaque native objects. */
export function equalRecordContent(before: unknown, after: unknown): boolean {
  if (Object.is(before, after)) return true;
  if (
    !before || !after || typeof before !== "object" ||
    typeof after !== "object"
  ) return false;
  if (Array.isArray(before) || Array.isArray(after)) {
    return Array.isArray(before) && Array.isArray(after) &&
      before.length === after.length && before.every((value, index) =>
        equalRecordContent(value, after[index])
      );
  }
  const prototype = Object.getPrototypeOf(before);
  if (
    prototype !== Object.getPrototypeOf(after) ||
    (prototype !== Object.prototype && prototype !== null)
  ) return false;
  const keys = Object.keys(before).filter((key) =>
    Reflect.get(before, key) !== undefined
  );
  return keys.length ===
      Object.keys(after).filter((key) => Reflect.get(after, key) !== undefined)
        .length && keys.every((key) =>
      Object.hasOwn(after, key) &&
      equalRecordContent(Reflect.get(before, key), Reflect.get(after, key))
    );
}
