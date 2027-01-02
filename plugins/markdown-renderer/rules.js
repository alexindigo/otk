// SPDX-License-Identifier: LGPL-3.0-only
import MarkdownIt from "markdown-it";

export function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
export function slugifyHeading(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim()
    .replace(/\s+/g, "-") || "heading";
}
export function parseTask(content) {
  const match = /^\[([ xX])\]\s+(?=\S)/.exec(content);
  return match
    ? {
      checked: match[1].toLowerCase() === "x",
      text: content.slice(match[0].length),
    }
    : null;
}
export function sourceAttributes(token) {
  return token.map
    ? ` data-source-line="${token.map[0]}" data-source-line-end="${
      token.map[1]
    }" data-line="L${token.map[0] + 1}"`
    : "";
}
export function frontMatter(state, start, end, silent) {
  if (
    start !== 0 ||
    state.src.slice(state.bMarks[0], state.eMarks[0]).trim() !== "---"
  ) return false;
  for (let line = 1; line < end; line++) {
    if (
      state.src.slice(state.bMarks[line], state.eMarks[line]).trim() !== "---"
    ) continue;
    if (silent) return true;
    const token = state.push("front_matter", "div", 0);
    token.content = state.src.slice(state.eMarks[0] + 1, state.bMarks[line]);
    token.map = [0, line + 1];
    state.line = line + 1;
    return true;
  }
  return false;
}
export function highlightInline(state, silent) {
  const start = state.pos;
  if (!state.src.startsWith("==", start)) return false;
  const end = state.src.indexOf("==", start + 2);
  if (end <= start + 2 || state.src.slice(start + 2, end).includes("\n")) {
    return false;
  }
  if (!silent) {
    const token = state.push("highlight", "mark", 0);
    token.content = state.src.slice(start + 2, end);
    token.children = [];
    state.md.inline.parse(token.content, state.md, state.env, token.children);
  }
  state.pos = end + 2;
  return true;
}
export function mathInline(state, silent) {
  const start = state.pos;
  if (state.src[start] !== "$" || /\s/.test(state.src[start + 1] ?? " ")) {
    return false;
  }
  const display = state.src.startsWith("$$", start);
  const delimiter = display ? "$$" : "$";
  let end = start + delimiter.length;
  while ((end = state.src.indexOf(delimiter, end)) !== -1) {
    if (
      state.src[end - 1] === "\\" || /\s/.test(state.src[end - 1]) ||
      /\d/.test(state.src[end + delimiter.length] ?? "")
    ) {
      end += delimiter.length;
      continue;
    }
    const content = state.src.slice(start + delimiter.length, end);
    if (!content || (!display && content.includes("\n"))) return false;
    if (!silent) {
      const token = state.push(
        display ? "math_display" : "math_inline",
        display ? "div" : "span",
        0,
      );
      token.content = content;
    }
    state.pos = end + delimiter.length;
    return true;
  }
  return false;
}
export function mathBlock(state, start, end, silent) {
  const first = state.src.slice(
    state.bMarks[start] + state.tShift[start],
    state.eMarks[start],
  ).trim();
  if (!first.startsWith("$$")) return false;
  let content = first.slice(2), last = start;
  if (!content.endsWith("$$") || !content.length) {
    for (last = start + 1; last < end; last++) {
      const line = state.src.slice(
        state.bMarks[last] + state.tShift[last],
        state.eMarks[last],
      );
      content += "\n" + line;
      if (line.trimEnd().endsWith("$$")) break;
    }
    if (last === end) return false;
  }
  if (silent) return true;
  const token = state.push("math_display", "div", 0);
  token.content = content.trimEnd().slice(0, -2).trim();
  token.map = [start, last + 1];
  state.line = last + 1;
  return true;
}
export function prepareBlocks(state) {
  const { tokens } = state;
  const slugs = new Set();
  const lists = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.type === "ordered_list_open" || token.type === "bullet_list_open"
    ) {
      lists.push({ token, count: 0 });
    } else if (token.type === "list_item_open") {
      if (lists.length) lists.at(-1).count++;
    } else if (
      token.type === "ordered_list_close" || token.type === "bullet_list_close"
    ) {
      const list = lists.pop();
      if (token.type === "ordered_list_close") {
        const digits =
          String(Number(list.token.attrGet("start") ?? 1) + list.count - 1)
            .length;
        if (digits > 2) {
          list.token.attrSet("style", `padding-inline-start: ${digits + 1}ch`);
        }
      }
    }
    if (token.map && token.nesting >= 0 && token.type !== "inline") {
      token.attrSet("data-source-line", String(token.map[0]));
      token.attrSet("data-source-line-end", String(token.map[1]));
      token.attrSet("data-line", `L${token.map[0] + 1}`);
    }
    if (token.type === "heading_open") {
      const base = slugifyHeading(
        tokens[i + 1].children?.map((t) =>
          t.type === "html_inline" ? "" : t.content
        ).join("") ?? tokens[i + 1].content,
      );
      let slug = base, n = 2;
      while (slugs.has(slug)) slug = `${base}-${n++}`;
      slugs.add(slug);
      token.attrSet("id", slug);
    }
  }
}
export function prepareTasksAndCallouts(state) {
  const { tokens } = state;
  for (let i = tokens.length - 1; i >= 2; i--) {
    const token = tokens[i];
    if (token.type !== "inline" || tokens[i - 1].type !== "paragraph_open") {
      continue;
    }
    if (tokens[i - 2].type === "list_item_open") {
      const task = parseTask(token.content);
      if (!task) continue;
      token.content = task.text;
      tokens[i - 2].attrJoin("class", "task-list-item");
      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content =
        `<input class="task-list-checkbox" type="checkbox" disabled${
          task.checked ? " checked" : ""
        }> `;
      tokens.splice(i, 0, checkbox);
    } else if (tokens[i - 2].type === "blockquote_open") {
      const match = /^\[!(\w+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n|$)/i.exec(
        token.content,
      );
      if (!match) continue;
      let close = i + 1, depth = 1;
      // Locate the matching blockquote, including nested quotes.
      for (close = i + 1; close < tokens.length; close++) {
        if (tokens[close].type === "blockquote_open") depth++;
        if (tokens[close].type === "blockquote_close" && --depth === 0) break;
      }
      const open = tokens[i - 2];
      open.type = "callout_open";
      open.tag = "div";
      open.attrSet("class", `callout callout-${match[1].toLowerCase()}`);
      if (match[2]) open.attrSet("data-callout-fold", match[2]);
      tokens[close].type = "callout_close";
      tokens[close].tag = "div";
      const title = new state.Token("html_block", "", 0);
      title.content = `<div class="callout-title">${
        escapeHtml(match[3] || match[1])
      }</div><div class="callout-body">\n`;
      token.content = token.content.slice(match[0].length);
      tokens.splice(i - 1, 0, title);
    }
  }
}
export function createMarkdown() {
  const md = new MarkdownIt({ html: true, linkify: true, breaks: false });
  md.linkify.set({ fuzzyLink: false });
  md.block.ruler.before("hr", "front_matter", frontMatter);
  md.block.ruler.before("fence", "math_block", mathBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  md.inline.ruler.before("escape", "math", mathInline);
  md.inline.ruler.before("emphasis", "highlight", highlightInline);
  md.core.ruler.after("block", "tasks_callouts", prepareTasksAndCallouts);
  md.core.ruler.push("source_blocks", prepareBlocks);
  md.renderer.rules.front_matter = (tokens, i) =>
    `<div class="front-matter"${sourceAttributes(tokens[i])}>${
      escapeHtml(tokens[i].content)
    }</div>\n`;
  md.renderer.rules.highlight = (tokens, i, options, env, self) =>
    `<mark>${self.renderInline(tokens[i].children, options, env)}</mark>`;
  md.renderer.rules.math_inline = (tokens, i) =>
    `<span class="otk-math-inline">${escapeHtml(tokens[i].content)}</span>`;
  md.renderer.rules.math_display = (tokens, i) =>
    `<div class="otk-math-block"${sourceAttributes(tokens[i])}>${
      escapeHtml(tokens[i].content)
    }</div>\n`;
  md.renderer.rules.callout_close = () => "</div></div>\n";
  md.renderer.rules.fence = (tokens, i) => {
    const token = tokens[i],
      lang = token.info.trim().split(/\s+/)[0].toLowerCase();
    const attrs = sourceAttributes(token);
    return lang === "mermaid"
      ? `<pre class="mermaid"${attrs}>${escapeHtml(token.content)}</pre>\n`
      : `<pre${attrs} data-code-start-line="${token.map[0] + 2}"><code${
        lang ? ` class="language-${escapeHtml(lang)}"` : ""
      }>${escapeHtml(token.content)}</code></pre>\n`;
  };
  return md;
}
export function renderMarkdown(text) {
  return createMarkdown().render(text);
}
