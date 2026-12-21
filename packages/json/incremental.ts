// SPDX-License-Identifier: LGPL-3.0-only
const escapes: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const jsonNumber = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const jsonWhitespace = /[ \t\r\n]*/y;

/** Once a token is unfinished or invalid, no later characters are consumed. */
class PrefixParser {
  #offset = 0;

  constructor(private readonly text: string) {}

  #space(): void {
    jsonWhitespace.lastIndex = this.#offset;
    this.#offset += jsonWhitespace.exec(this.text)![0].length;
  }

  #take(char: string): boolean {
    if (this.text[this.#offset] !== char) return false;
    this.#offset++;
    return true;
  }

  #unfinished<T>(value: T): T {
    this.#offset = this.text.length;
    return value;
  }

  #string(): { text: string; closed: boolean } {
    this.#offset++; // Opening quote.
    let result = "", start = this.#offset;
    while (this.#offset < this.text.length) {
      const char = this.text[this.#offset];
      if (char === '"') {
        result += this.text.slice(start, this.#offset++);
        return { text: result, closed: true };
      }
      if (this.text.charCodeAt(this.#offset) < 0x20) break;
      if (char !== "\\") {
        this.#offset++;
        continue;
      }
      const escape = this.text[this.#offset + 1];
      if (escape === "u") {
        const digits = this.text.slice(this.#offset + 2, this.#offset + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(digits)) break;
        result += this.text.slice(start, this.#offset) +
          String.fromCharCode(Number.parseInt(digits, 16));
        this.#offset += 6;
      } else {
        if (!Object.hasOwn(escapes, escape)) break;
        result += this.text.slice(start, this.#offset) + escapes[escape];
        this.#offset += 2;
      }
      start = this.#offset;
    }
    return this.#unfinished({
      text: result + this.text.slice(start, this.#offset),
      closed: false,
    });
  }

  #object(): Record<string, unknown> {
    this.#offset++;
    const result: Record<string, unknown> = {};
    this.#space();
    if (this.#take("}")) return result;
    do {
      this.#space();
      if (this.text[this.#offset] !== '"') break;
      const key = this.#string();
      if (!key.closed) break;
      this.#space();
      if (!this.#take(":")) break;
      const value = this.value();
      if (value === undefined) break;
      // Match native JSON: every key is an own data property.
      Object.defineProperty(result, key.text, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.#space();
      if (this.#take("}")) return result;
    } while (this.#take(","));
    return this.#unfinished(result);
  }

  #array(): unknown[] {
    this.#offset++;
    const result: unknown[] = [];
    this.#space();
    if (this.#take("]")) return result;
    do {
      const value = this.value();
      if (value === undefined) break;
      result.push(value);
      this.#space();
      if (this.#take("]")) return result;
    } while (this.#take(","));
    return this.#unfinished(result);
  }

  #literal<T>(word: string, value: T): T | undefined {
    if (!this.text.startsWith(word, this.#offset)) return;
    this.#offset += word.length;
    return value;
  }

  #number(): number | undefined {
    jsonNumber.lastIndex = this.#offset;
    const match = jsonNumber.exec(this.text);
    if (!match) return;
    this.#offset += match[0].length;
    return Number(match[0]);
  }

  value(): unknown {
    this.#space();
    switch (this.text[this.#offset]) {
      case "{":
        return this.#object();
      case "[":
        return this.#array();
      case '"':
        return this.#string().text;
      case "t":
        return this.#literal("true", true);
      case "f":
        return this.#literal("false", false);
      case "n":
        return this.#literal("null", null);
      default:
        return this.#number();
    }
  }
}

export function parsePartialJson(text: string): unknown {
  try {
    return new PrefixParser(text).value();
  } catch (error) {
    // Excessively nested malformed input can exhaust the recursive descent.
    // A stream preview must not propagate that engine limit to its consumer.
    if (!(error instanceof RangeError)) throw error;
  }
}
