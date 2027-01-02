// SPDX-License-Identifier: LGPL-3.0-only
import DOMPurify from "dompurify";
import { parseJson } from "@otk/json";
import { safeExternalHref } from "@otk/client";
import {
  browserThemeEnvironment,
  registerOtkThemes,
  ThemeEngine,
  ThemeRegistry,
} from "@otk/ui";
import { enhanceCodeBlocks } from "./code-blocks.ts";
import { highlightLines, parseLineHash } from "./line-highlight.ts";
import { previewThemeOrigin } from "./channel.ts";
import "./preview.css";

interface Payload {
  html?: string;
  title?: string;
  name: string;
  logicalPath: string;
  rawUrl: string;
  theme?: string;
  systemLight?: string;
  error?: string;
  tooLarge?: number;
  sourceFallback?: string;
}
const payload = parseJson<Payload>(
  document.getElementById("otk-preview-data")?.textContent ?? "{}",
);
const root = document.getElementById("otk-preview")!;
const registry = new ThemeRegistry();
registerOtkThemes(registry);
const themes = new ThemeEngine(
  registry,
  browserThemeEnvironment(),
  payload.theme ?? "otk-dark",
  payload.systemLight,
);
themes.start();
document.title = payload.title ?? payload.name ?? "File preview";
root.innerHTML = DOMPurify.sanitize(payload.html ?? "");

export function mountFallback(): void {
  if (!payload.error && !payload.tooLarge) return;
  const notice = document.createElement("p"),
    raw = document.createElement("a"),
    source = document.createElement("pre");
  notice.className = "otk-preview-notice";
  notice.textContent = payload.error ??
    `Preview limit ${Math.round(payload.tooLarge! / 1024 / 1024)} MB.`;
  raw.href = payload.rawUrl;
  raw.textContent = "Open raw file";
  source.textContent = payload.sourceFallback ?? "";
  root.append(notice, raw, source);
}
mountFallback();
const diagrams = [...root.querySelectorAll<HTMLElement>(".mermaid")];
for (const node of diagrams) {
  node.dataset.mermaidSource = node.textContent ?? "";
}
let diagramRevision = 0;
export async function renderDiagrams(): Promise<void> {
  if (!diagrams.length) return;
  const revision = ++diagramRevision;
  const mermaid = (await import("mermaid")).default;
  if (revision !== diagramRevision) return;
  const theme = themes.snapshot();
  mermaid.initialize({
    startOnLoad: false,
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      darkMode: theme.mode === "dark",
      background: theme.colors.bg,
      primaryColor: theme.colors.surface,
      primaryTextColor: theme.colors.fg,
      lineColor: theme.colors["fg-muted"],
    },
  });
  for (const [i, node] of diagrams.entries()) {
    try {
      const { svg } = await mermaid.render(
        `otk-mermaid-${revision}-${i}`,
        node.dataset.mermaidSource!,
      );
      if (revision !== diagramRevision) return;
      node.innerHTML = svg;
      node.classList.remove("is-diagram-error");
    } catch {
      if (revision !== diagramRevision) return;
      node.textContent = node.dataset.mermaidSource!;
      node.classList.add("is-diagram-error");
    }
  }
}
export async function renderMath(): Promise<void> {
  const nodes = [
    ...root.querySelectorAll<HTMLElement>(".otk-math-inline, .otk-math-block"),
  ];
  if (!nodes.length) return;
  const katex = (await import("katex")).default;
  await import("katex/dist/katex.min.css");
  for (const node of nodes) {
    katex.render(node.textContent ?? "", node, {
      displayMode: node.classList.contains("otk-math-block"),
      throwOnError: false,
    });
  }
}
export function applyHash(): void {
  if (parseLineHash(location.hash)) highlightLines(root, location.hash);
  else if (location.hash) {
    root.querySelectorAll(".is-line-highlight").forEach((node) =>
      node.classList.remove("is-line-highlight")
    );
    try {
      document.getElementById(decodeURIComponent(location.hash.slice(1)))
        ?.scrollIntoView();
    } catch { /* malformed anchor */ }
  }
}
themes.subscribe(() => {
  void renderDiagrams().then(applyHash);
});
let shellOrigin = location.origin;
let shellOriginPinned = false;
globalThis.addEventListener("message", (event) => {
  if (
    event.data?.type !== "otk-preview-theme" ||
    typeof event.data.theme !== "string"
  ) return;
  const origin = previewThemeOrigin(
    shellOriginPinned ? shellOrigin : undefined,
    event.origin,
    event.source === globalThis.parent,
  );
  if (origin === undefined) return;
  shellOrigin = origin;
  shellOriginPinned = true;
  themes.commit(event.data.theme, event.data.systemLight);
});
globalThis.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && globalThis.parent !== document.defaultView) {
    globalThis.parent.postMessage(
      { type: "otk-preview-escape" },
      shellOrigin,
    );
  }
});
root.addEventListener("click", (event) => {
  const anchor = (event.target as Element).closest<HTMLAnchorElement>(
    "a[href]",
  );
  if (!anchor) return;
  const href = anchor.getAttribute("href")!;
  if (href.startsWith("#")) return;
  if (safeExternalHref(href)) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    return;
  }
  const url = new URL(anchor.href);
  if (
    url.origin !== location.origin ||
    !url.pathname.includes("/api/local-file/") ||
    globalThis.parent === document.defaultView
  ) return;
  const route = /\/api\/local-file\/[^/]+\/(.+)$/.exec(url.pathname);
  if (!route) return;
  event.preventDefault();
  const path = "/" + route[1].split("/").map(decodeURIComponent).join("/");
  globalThis.parent.postMessage({
    type: "otk-preview-open-file",
    path,
    line: parseLineHash(url.hash),
  }, shellOrigin);
});
globalThis.addEventListener("hashchange", applyHash);
root.addEventListener("load", applyHash, true);
applyHash();
await Promise.all([enhanceCodeBlocks(root), renderDiagrams(), renderMath()]);
await document.fonts.ready;
applyHash();
