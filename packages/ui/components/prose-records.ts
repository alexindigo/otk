// SPDX-License-Identifier: LGPL-3.0-only
export interface ProseRecord<T> {
  readonly index: number;
  readonly value: T;
}

function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Compact DOM keys; exact content resolves collisions within each slot. */
export function proseContentKeys<T>(hash = contentHash) {
  const slots = new Map<string, T[]>();
  const records = new WeakMap<ProseRecord<T>, string>();
  return (record: ProseRecord<T>): string => {
    const retained = records.get(record);
    if (retained !== undefined) return retained;
    const content = JSON.stringify(record.value) ?? "";
    const base = `${record.index}:${hash(content)}`;
    const slot = slots.get(base) ?? [];
    let index = slot.findIndex((value) =>
      Object.is(value, record.value) || JSON.stringify(value) === content
    );
    if (index < 0) {
      index = slot.push(record.value) - 1;
      slots.set(base, slot);
    }
    const key = `${base}:${index}`;
    records.set(record, key);
    return key;
  };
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
