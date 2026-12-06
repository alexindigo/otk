// SPDX-License-Identifier: LGPL-3.0-only
import type { Token, Tokens } from "marked";
import type { Block } from "@otk/protocol";
import { blocks, lex } from "./markdown.ts";

type SettledMarkdown = { readonly settled: Block[]; readonly pending: string };
type Snapshot = { revision: number; blocks: Block[] };

const blankLine = /\n *\n$/;
const completeLine = (text: string) => text.includes("\n");

function intrinsicEnd(token: Token, next: string | undefined): boolean {
  if (!token.raw.endsWith("\n") && next !== "\n") return false;
  if (token.type === "heading" || token.type === "hr") return true;
  if (token.type !== "code") return false;
  const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(token.raw);
  if (!opening) return false;
  const lines = token.raw.slice(opening[0].length).replace(/\n+$/, "");
  const lastLine = lines.slice(lines.lastIndexOf("\n") + 1);
  const closing = /^ {0,3}([`~]+) *$/.exec(lastLine);
  return closing?.[1].startsWith(opening[1]) ?? false;
}

function dependsOnSuffix(token: Token): boolean {
  const brackets = token.raw.includes("[");
  if (!brackets && !token.raw.includes("<")) return false;
  switch (token.type) {
    case "code":
    case "codespan":
    case "escape":
    case "checkbox":
      return false;
    case "html": {
      // Inline HTML can leave Marked's inLink or inRawBlock state active in
      // later blocks. Reparse that opener with the rest of its lexical context.
      const tag = token as Tokens.Tag;
      return tag.block === false && (tag.inLink || tag.inRawBlock);
    }
    case "link":
    case "image": {
      // A simple inline link has an explicit destination, not a definition.
      // Hold ambiguous/compound labels and any references inside the label.
      if (brackets && !/^!?\[[^[\]\\]*\]\(/.test(token.raw)) return true;
      return token.type === "link" &&
        (token as Tokens.Link).tokens.some(dependsOnSuffix);
    }
    case "table": {
      const table = token as Tokens.Table;
      const depends = (cell: Tokens.TableCell) =>
        cell.tokens.some(dependsOnSuffix);
      return table.header.some(depends) ||
        table.rows.some((row) => row.some(depends));
    }
    case "list":
      return (token as Tokens.List).items.some((item) =>
        item.tokens.some(dependsOnSuffix)
      );
    case "text":
    case "paragraph":
    case "heading":
    case "strong":
    case "em":
    case "del":
      return token.tokens?.some(dependsOnSuffix) ?? brackets;
    default:
      return true;
  }
}

/** A completed ATX opener irrevocably interrupts the preceding block. */
function interrupts(token: Token): boolean {
  return token.type === "heading" &&
    /^ {0,3}#{1,6}(?:[ \t][^\n]*)?\n/.test(token.raw);
}

/**
 * Advance only through closed top-level source. In particular, a token merely
 * followed by another token at EOF isn't closed: a partial interrupter can
 * disappear, a setext underline can reach back past a rule, and containers
 * can consume subsequent lines even after a blank line.
 */
function settledBoundary(tokens: Token[], source: string) {
  let count = 0;
  let length = 0;
  const settle = (tokens: number, chars: number) => {
    count = tokens;
    length = chars;
  };
  let offset = 0;
  let previous: Token | undefined;
  let previousClosed = false;
  let previousHasBlank = false;
  let gap = false;
  for (const [i, token] of tokens.entries()) {
    // Marked can consume source without yielding a corresponding token (e.g.
    // a duplicate definition). An ambiguous offset cannot be cached.
    if (!source.startsWith(token.raw, offset)) break;
    const start = offset;
    offset += token.raw.length;
    if (token.type === "space") {
      // Whitespace on an incomplete line can still become block indentation.
      const through = start + token.raw.lastIndexOf("\n") + 1;
      // Include the newline that Marked may attach to the preceding token.
      gap ||= blankLine.test(source.slice(Math.max(0, start - 1), through));
      if (
        !previous || gap && previous.type !== "list" &&
          !(previous.type === "code" && !previousClosed)
      ) {
        settle(i + 1, through);
      }
      continue;
    }
    if (
      previous && (interrupts(token) ||
        (previousHasBlank || gap) && completeLine(token.raw))
    ) {
      settle(i, start);
    }
    // Definitions can arrive later, including multiline labels and malformed
    // inline links that fall back to references. Keep that lexical dependency
    // (and everything after it) in the reparsed suffix.
    if (dependsOnSuffix(token)) break;
    previousClosed = intrinsicEnd(token, source[offset]);
    if (i === count && previousClosed) settle(i + 1, offset);
    previousHasBlank = blankLine.test(token.raw);
    if (previousHasBlank && token.type === "table") settle(i + 1, offset);
    previous = token;
    gap = false;
  }
  return { count, length };
}

/** An unfinished part owns its raw source. Stable prefixes are never re-lexed. */
export class StreamingMarkdown {
  #text = "";
  get text(): string {
    return this.#text;
  }
  #offset = 0;
  #rawOffset = 0;
  #stable: Block[] = [];
  #published = 0;
  #normalized = "";
  #cr = false;
  #revision = 0;
  #parsed?: Snapshot;
  #partition?: SettledMarkdown;
  constructor(text: string = "") {
    this.append(text);
  }
  append(delta: string): void {
    if (!delta) return;
    const joinedCR = this.#cr && delta.startsWith("\n");
    if (joinedCR && this.#rawOffset === this.#text.length) this.#rawOffset++;
    this.#text += delta;
    // Normalize only the new raw source, carrying CR across native chunks.
    this.#normalized += (joinedCR ? delta.slice(1) : delta).replace(
      /\r\n|\r/g,
      "\n",
    );
    this.#cr = delta.endsWith("\r");
    this.#revision++;
    this.#parsed = undefined;
    this.#partition = undefined;
  }
  replace(text: string): void {
    if (text.startsWith(this.text)) {
      this.append(text.slice(this.text.length));
      return;
    }
    this.#text = "";
    this.#normalized = "";
    this.#cr = false;
    this.#offset = this.#rawOffset = this.#published = 0;
    this.#stable = [];
    this.#parsed = undefined;
    this.#partition = undefined;
    this.#revision++;
    this.append(text);
  }
  flush(): { from: number; blocks: Block[] } {
    const parsed = this.snapshot();
    const result = {
      from: this.#published,
      blocks: parsed.blocks.slice(this.#published),
    };
    this.#published = this.#stable.length;
    return result;
  }
  snapshot(): Snapshot {
    if (this.#parsed) return this.#parsed;
    const tail = this.#normalized.slice(this.#offset);
    const { tokens } = lex(tail);
    const boundary = settledBoundary(tokens, tail);
    // Each token is converted once; stable objects belong to this producer.
    const converted = tokens.map((token) => blocks([token]));
    const result = {
      revision: this.#revision,
      blocks: [...this.#stable, ...converted.flat()],
    };
    for (let i = 0; i < boundary.count; i++) {
      this.#stable.push(...converted[i]);
    }
    this.#offset += boundary.length;
    for (let i = 0; i < boundary.length; i++) {
      if (
        this.#text[this.#rawOffset++] === "\r" &&
        this.#text[this.#rawOffset] === "\n"
      ) this.#rawOffset++;
    }
    return this.#parsed = result;
  }

  splitSettled(streaming: boolean): SettledMarkdown {
    const { blocks } = this.snapshot();
    return streaming
      ? this.#partition ??= {
        settled: blocks.slice(0, this.#stable.length),
        pending: this.#text.slice(this.#rawOffset),
      }
      : { settled: blocks, pending: "" };
  }

  finish(): Snapshot {
    return this.snapshot();
  }
}

export function splitSettled(
  text: string,
  streaming: boolean,
): SettledMarkdown {
  return new StreamingMarkdown(text).splitSettled(streaming);
}
