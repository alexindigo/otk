// SPDX-License-Identifier: LGPL-3.0-only
import { copyText, highlightBlock, type HighlightToken, toggle } from "@otk/ui";

/** Split tokens into stable source lines without losing syntax colors. */
export function codeLines(
  tokens: readonly HighlightToken[],
): HighlightToken[][] {
  const lines: HighlightToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.content.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i) lines.push([]);
      if (parts[i]) lines.at(-1)!.push({ ...token, content: parts[i] });
    }
  }
  return lines;
}
export function mountCodeLines(
  code: HTMLElement,
  tokens: readonly HighlightToken[],
  start: number,
): void {
  code.replaceChildren(
    ...codeLines(tokens).map((tokens, i) => {
      const line = document.createElement("span");
      line.className = "line";
      line.dataset.codeLine = String(start + i);
      for (const token of tokens) {
        const span = document.createElement("span");
        span.textContent = token.content;
        if (token.color) span.style.color = token.color;
        if ((token.fontStyle ?? 0) & 1) span.style.fontStyle = "italic";
        if ((token.fontStyle ?? 0) & 2) span.style.fontWeight = "bold";
        if ((token.fontStyle ?? 0) & 4) span.style.textDecoration = "underline";
        line.append(span);
      }
      if (!tokens.length) line.append(document.createTextNode("\u200b"));
      return line;
    }),
  );
}
export async function enhanceCodeBlocks(root: HTMLElement): Promise<void> {
  await Promise.all(
    [...root.querySelectorAll<HTMLElement>("pre > code")].map(async (code) => {
      const pre = code.parentElement!,
        text = (code.textContent ?? "").replace(/\n$/, "");
      const start = Number(pre.dataset.codeStartLine ?? 1);
      mountCodeLines(code, [{ content: text }], start);
      const controls = document.createElement("div");
      controls.className = "otk-preview-code-controls";
      const copy = document.createElement("button"),
        wrap = document.createElement("button");
      copy.textContent = "Copy";
      wrap.textContent = "Wrap";
      copy.onclick = async () => {
        try {
          await copyText(text);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Copy failed";
        }
      };
      function setWrap(on: boolean): void {
        pre.classList.toggle("is-wrapped", on);
        for (
          const [name, value] of Object.entries(
            toggle({ on, attributesOnly: true }),
          )
        ) {
          if (value !== undefined) wrap.setAttribute(name, value);
        }
      }
      setWrap(false);
      wrap.onclick = () => setWrap(!pre.classList.contains("is-wrapped"));
      controls.append(copy, wrap);
      pre.before(controls);
      const lang = /language-([^\s]+)/.exec(code.className)?.[1] ?? "text";
      const highlighter = highlightBlock(lang, text);
      const tokens: HighlightToken[] = [];
      try {
        await highlighter.capture({
          generation: 1,
          lang,
          text,
          streaming: false,
        }, (chunk) => {
          tokens.splice(
            chunk.from,
            tokens.length - chunk.from,
            ...chunk.tokens,
          );
        });
        if (tokens.length) mountCodeLines(code, tokens, start);
        code.dataset.highlighted = "true";
      } catch {
        // The exact source remains readable when an optional grammar fails.
        code.dataset.highlighted = "false";
      } finally {
        highlighter.dispose();
      }
    }),
  );
}
