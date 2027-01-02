// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import {
  parseTask,
  renderMarkdown,
  slugifyHeading,
} from "../../../plugins/markdown-renderer/rules.js";
import { renderFile } from "../../../plugins/markdown-renderer/service.js";
import { PluginCatalog } from "../../../core/plugins/catalog.ts";
import { PluginHost } from "../../../core/plugins/host.ts";
import { tempDir, test } from "../../support/resources.ts";

test("built-in Markdown renderer renders through the real Worker request channel", async () => {
  const catalog = new PluginCatalog(await tempDir("markdown-worker-"));
  const ready = Promise.withResolvers<void>();
  const host = new PluginHost({
    catalog,
    rpc: () => {
      throw new Error("Unexpected RPC");
    },
    changed(status) {
      if (status.status === "ready") ready.resolve();
      if (status.status === "failed" || status.status === "degraded") {
        ready.reject(new Error(status.lastError));
      }
    },
  });
  try {
    const entry = (await catalog.discover()).find((entry) =>
      entry.id === "markdown-renderer"
    )!;
    await host.start(entry);
    await ready.promise;
    const result = await host.request<{ html: string }>(
      "builtin",
      entry.id,
      "render",
      "markdown",
      { name: "test.md", text: "# Real rendering" },
    );
    assertStringIncludes(result.html, ">Real rendering</h1>");
  } finally {
    await host.close();
  }
});

Deno.test("Markdown renders GFM, frontmatter, tasks, highlights, links and Unicode anchors", () => {
  const html = renderMarkdown(
    "---\ntitle: <Plan>\n---\n# H\u00e9llo\n# H\u00e9llo\n# H\u00e9llo-2\n# H\u00e9llo\n\n| A | B |\n| - | - |\n| one | two |\n\n- [ ] pending\n- [x] done\n- [X] also done\n- [ ]\n\n~~gone~~ ==hello **world**== `==code==` README.md https://example.com\n\n![drawing](./image.png)\n",
  );
  assertStringIncludes(
    html,
    'class="front-matter" data-source-line="0" data-source-line-end="3"',
  );
  assertStringIncludes(html, "&lt;Plan&gt;");
  assertStringIncludes(html, 'id="h\u00e9llo"');
  assertStringIncludes(html, 'id="h\u00e9llo-2"');
  assertStringIncludes(html, 'id="h\u00e9llo-2-2"');
  assertStringIncludes(html, 'id="h\u00e9llo-3"');
  assertStringIncludes(html, "<table");
  assertEquals((html.match(/type="checkbox"/g) ?? []).length, 3);
  assertEquals((html.match(/disabled checked/g) ?? []).length, 2);
  assertStringIncludes(html, "<s>gone</s>");
  assertStringIncludes(html, "<mark>hello <strong>world</strong></mark>");
  assertStringIncludes(html, "<code>==code==</code>");
  assert(!html.includes('href="http://README.md'));
  assertStringIncludes(html, 'href="https://example.com"');
  assertStringIncludes(html, 'src="./image.png"');
  assertStringIncludes(
    renderMarkdown("999. first\n1000. second"),
    "padding-inline-start: 5ch",
  );
  assertEquals(parseTask("[ ]"), null);
  assertEquals(parseTask("[x] done"), { checked: true, text: "done" });
  assertEquals(slugifyHeading("!!!"), "heading");
  assertEquals(
    renderFile({ name: "test.md", text: "# Test" }).title,
    "test.md",
  );
});
Deno.test("Markdown callouts preserve nested structure, optional title and folding marker", () => {
  const html = renderMarkdown(
    "> [!NoTe]- A title\n> hello **there**\n>\n> > [!TIP] Nested\n> > body\n\nAfter",
  );
  assertStringIncludes(html, 'class="callout callout-note"');
  assertStringIncludes(html, 'data-callout-fold="-"');
  assertStringIncludes(html, '<div class="callout-title">A title</div>');
  assertStringIncludes(html, '<div class="callout-body">');
  assertStringIncludes(html, "<strong>there</strong>");
  assertStringIncludes(html, "callout-tip");
  assert(!html.includes("[!"));
  assertStringIncludes(html, "After</p>");
});
Deno.test("Markdown parses math before emphasis and escapes without treating currency as math", () => {
  const html = renderMarkdown(
    "$a_b + \\\\alpha$ and $5 and $10\n\n$$\nx_i \\\\ y_j\n$$\n\n$$x^2$$",
  );
  assertStringIncludes(
    html,
    '<span class="otk-math-inline">a_b + \\\\alpha</span>',
  );
  assertStringIncludes(html, "$5 and $10");
  assertStringIncludes(
    html,
    'class="otk-math-block" data-source-line="2" data-source-line-end="5"',
  );
  assertStringIncludes(html, "x_i \\\\ y_j");
  assert(!html.includes("<em>"));
  assertStringIncludes(renderMarkdown("`$code$`"), "<code>$code$</code>");
});
Deno.test("Markdown fences and blocks carry source ranges and first code body line", () => {
  const html = renderMarkdown(
    "# Heading\n\nParagraph starts\nand continues\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n```mermaid\ngraph TD; A-->B\n```\n",
  );
  assertMatch(
    html,
    /<p data-source-line="2" data-source-line-end="4" data-line="L3">/,
  );
  assertMatch(
    html,
    /<pre data-source-line="5" data-source-line-end="9" data-line="L6" data-code-start-line="7"><code class="language-ts">/,
  );
  assertMatch(
    html,
    /<pre class="mermaid" data-source-line="10" data-source-line-end="13"/,
  );
  assertStringIncludes(html, "A--&gt;B");
  assert(!renderMarkdown("==line\nbreak==").includes("<mark>"));
});
