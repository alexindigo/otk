// SPDX-License-Identifier: LGPL-3.0-only
import { renderMarkdown } from "./rules.js";

export function activate(ctx) {
  ctx.renderers.register("markdown", renderFile);
}
export function renderFile({ name, text }) {
  return { html: renderMarkdown(text), title: name };
}
