// SPDX-License-Identifier: LGPL-3.0-only
export interface SourceBlock {
  start: number;
  end: number;
}
export function parseLineHash(
  hash: string,
): { start: number; end: number } | undefined {
  const match = /^#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(hash);
  if (!match) return;
  const start = Number(match[1]), end = Number(match[2] ?? match[1]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      end >= start
    ? { start, end }
    : undefined;
}
/** Remove enclosing ancestors, retaining the most specific intersecting blocks. */
export function selectLineTarget<T extends SourceBlock>(
  blocks: readonly T[],
  from: number,
  to: number,
): T[] {
  const intersecting = blocks.filter((block) =>
    block.start + 1 <= to && block.end >= from && block.end > block.start
  );
  if (intersecting.length) {
    return intersecting.filter((block) =>
      !intersecting.some((other) =>
        other !== block && other.start >= block.start &&
        other.end <= block.end &&
        other.end - other.start < block.end - block.start
      )
    );
  }
  const preceding = blocks.filter((block) => block.end < from).toSorted((
    a,
    b,
  ) => b.end - a.end || (a.end - a.start) - (b.end - b.start));
  return preceding.length ? [preceding[0]] : [];
}
export function highlightLines(root: HTMLElement, hash: string): void {
  for (const element of root.querySelectorAll(".is-line-highlight")) {
    element.classList.remove("is-line-highlight");
  }
  const range = parseLineHash(hash);
  if (!range) return;
  const blocks = [
    ...root.querySelectorAll<HTMLElement>(
      "[data-source-line][data-source-line-end]",
    ),
  ].map((element) => ({
    element,
    start: Number(element.dataset.sourceLine),
    end: Number(element.dataset.sourceLineEnd),
  }));
  let first: HTMLElement | undefined;
  for (const block of selectLineTarget(blocks, range.start, range.end)) {
    const code = [
      ...block.element.querySelectorAll<HTMLElement>("[data-code-line]"),
    ].filter((line) =>
      Number(line.dataset.codeLine) >= range.start &&
      Number(line.dataset.codeLine) <= range.end
    );
    for (const element of code.length ? code : [block.element]) {
      element.classList.add("is-line-highlight");
      first ??= element;
    }
  }
  first?.scrollIntoView({ block: "center" });
}
