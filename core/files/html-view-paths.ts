// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, normalize, toFileUrl } from "@std/path/posix";
import { type DefaultTreeAdapterMap, parse as parseHtml } from "parse5";
// @deno-types="@types/css-tree"
import { parse, walk } from "css-tree";
import { validateLocalPath } from "./local-files.ts";

/** URL semantics keep queries/fragments out of the normalized file capability. */
function localReference(value: string, base: URL): URL | undefined {
  const text = value.trim();
  if (!text || /^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(text)) return;
  try {
    const url = new URL(text, base);
    if (url.protocol !== "file:" || url.host) return;
    return url;
  } catch {
    return;
  }
}

function referencePath(value: string, base: URL): string | undefined {
  const url = localReference(value, base);
  if (!url) return;
  try {
    const path = normalize(fromFileUrl(url));
    validateLocalPath(path);
    return path;
  } catch {
    return;
  }
}

/** CSS-tree excludes comments/strings and decodes CSS escapes in URL nodes. */
export function collectCssViewPaths(cssText: string, resolvedCssPath: string) {
  const paths = new Set<string>();
  const base = toFileUrl(resolvedCssPath);
  const tree = parse(cssText, { parseCustomProperty: true });
  walk(tree, (node) => {
    if (node.type === "Url") {
      const path = referencePath(node.value, base);
      if (path) paths.add(path);
    } else if (
      node.type === "Atrule" && node.name.toLowerCase() === "import" &&
      node.prelude?.type === "AtrulePrelude"
    ) {
      const first = node.prelude.children.first;
      if (first?.type === "String") {
        const path = referencePath(first.value, base);
        if (path) paths.add(path);
      }
    }
  });
  return paths;
}

function htmlElements(htmlText: string): DefaultTreeAdapterMap["element"][] {
  const elements: DefaultTreeAdapterMap["element"][] = [];
  const pending: DefaultTreeAdapterMap["node"][] = [parseHtml(htmlText)];
  while (pending.length) {
    const node = pending.pop()!;
    if ("tagName" in node) elements.push(node);
    if ("childNodes" in node) pending.push(...node.childNodes.toReversed());
  }
  return elements;
}

/** Only resource declarations authorize reads, never links or script strings. */
export function collectHtmlViewPaths(
  htmlText: string,
  resolvedHtmlPath: string,
): ReadonlySet<string> {
  const paths = new Set([normalize(resolvedHtmlPath)]);
  const document = toFileUrl(resolvedHtmlPath);
  // A real HTML parse excludes comments, raw text, and inert template content;
  // markup-looking strings cannot accidentally expand a token's authority.
  const tags = htmlElements(htmlText);
  const baseHref = tags.find((tag) =>
    tag.tagName === "base" && tag.attrs.some((attr) => attr.name === "href")
  )?.attrs.find((attr) => attr.name === "href")?.value;
  const base = baseHref === undefined || !baseHref.trim() ||
      baseHref.trim().startsWith("#")
    ? document
    : localReference(baseHref, document);
  if (!base) return paths;
  for (const tag of tags) {
    const name = tag.tagName;
    const attrs = new Map(tag.attrs.map((attr) => [attr.name, attr.value]));
    const attributes = name === "link"
      ? ["href"]
      : ["script", "img", "source", "audio"].includes(name)
      ? ["src"]
      : name === "video"
      ? ["src", "poster"]
      : [];
    for (const attribute of attributes) {
      const path = referencePath(attrs.get(attribute) ?? "", base);
      if (path) paths.add(path);
    }
    // Inline CSS resolves against the document's base, not the HTML's directory.
    if (name === "style") {
      const css = tag.childNodes.map((child) =>
        "value" in child ? child.value : ""
      ).join("");
      for (const path of collectCssViewPaths(css, fromFileUrl(base))) {
        paths.add(path);
      }
    }
  }
  return paths;
}
