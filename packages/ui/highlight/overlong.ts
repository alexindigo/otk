// SPDX-License-Identifier: LGPL-3.0-only
import { sourceLine } from "./lines.ts";
import { isOverlongHighlightLine } from "./policy.ts";
import type { HighlightToken } from "./types.ts";

/**
 * Tokenize contiguous normal lines without their final ending. The caller owns
 * grammar state across calls; skipped lines never enter or advance that state.
 * Only the tokenizer's input is normalized, never the emitted source endings.
 */
export function tokenizeLinesWithLengthGuard(
  source: string,
  hasCarriageReturns: boolean,
  tokenizeSegment: (text: string) => HighlightToken[][],
): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let offset = 0;
  while (offset < source.length) {
    let line = sourceLine(source, offset, hasCarriageReturns);
    if (isOverlongHighlightLine(line.contentEnd - offset)) {
      tokens.push({ content: source.slice(offset, line.contentEnd) });
      if (line.ending) tokens.push({ content: line.ending });
      offset = line.end;
      continue;
    }
    const start = offset, endings: string[] = [];
    let contentEnd = offset;
    do {
      endings.push(line.ending);
      contentEnd = line.contentEnd;
      offset = line.end;
      if (offset >= source.length) break;
      line = sourceLine(source, offset, hasCarriageReturns);
    } while (!isOverlongHighlightLine(line.contentEnd - offset));
    const text = source.slice(start, contentEnd);
    const rows = tokenizeSegment(
      hasCarriageReturns ? text.replace(/\r\n|\r/g, "\n") : text,
    );
    for (let index = 0; index < endings.length; index++) {
      tokens.push(...rows[index]);
      if (endings[index]) tokens.push({ content: endings[index] });
    }
  }
  return tokens;
}
