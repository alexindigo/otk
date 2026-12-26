// SPDX-License-Identifier: LGPL-3.0-only
import { countLabel } from "@otk/client";

/** SVG favicons cannot load external images, so embed the supplied PNG bytes. */
export function markDataURL(bytes: Uint8Array): string {
  return `data:image/png;base64,${
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
  }`;
}

export function faviconSVG(input: {
  mark?: string;
  count: number;
  font: string;
  attention: string;
  bg: string;
}): string {
  const escape = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll(
      "<",
      "&lt;",
    ).replaceAll(">", "&gt;");
  const font = escape(input.font);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">${
    input.mark
      ? `<image href="${
        escape(input.mark)
      }" width="32" height="32" preserveAspectRatio="xMidYMid meet"/>`
      : ""
  }${
    input.count > 0
      ? `<circle cx="23" cy="9" r="9" fill="${
        escape(input.attention)
      }"/><text x="23" y="12" text-anchor="middle" font-family="${font}" font-size="9" fill="${
        escape(input.bg)
      }">${input.count > 99 ? "99+" : input.count}</text>`
      : ""
  }</svg>`;
}

/** Paint a canonical session count; the favicon is not a delivery channel. */
export function attentionBadge(
  mark?: URL,
): { update(next: number): void; stop(): void } {
  let count = 0;
  let source: string | undefined;
  let stopped = false;
  const request = new AbortController();
  const original = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const icon = original ?? document.createElement("link");
  const href = original?.getAttribute("href"),
    title = original?.getAttribute("title");
  if (!original) {
    icon.rel = "icon";
    document.head.append(icon);
  }
  const paint = () => {
    const style = getComputedStyle(document.documentElement);
    const svg = faviconSVG({
      mark: source,
      count,
      bg: style.getPropertyValue("--otk-bg").trim(),
      font: style.getPropertyValue("--font-ui").trim(),
      attention: style.getPropertyValue("--otk-attention").trim(),
    });
    icon.href = "data:image/svg+xml," + encodeURIComponent(svg);
    icon.title = count
      ? countLabel(count, "session needs attention", "sessions need attention")
      : "OTK";
  };
  const observer = new MutationObserver(paint);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  paint();
  if (mark) {
    void fetch(mark, { signal: request.signal }).then(async (response) => {
      if (!response.ok) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (stopped) return;
      source = markDataURL(bytes);
      paint();
    }).catch(() => {
      // Keep the count-only favicon if the optional mark cannot be loaded.
    });
  }
  return {
    update(next: number) {
      if (count === next) return;
      count = next;
      paint();
    },
    stop() {
      stopped = true;
      request.abort();
      observer.disconnect();
      if (!original) icon.remove();
      else {
        if (href === null) icon.removeAttribute("href");
        else if (href !== undefined) icon.setAttribute("href", href);
        if (title === null) icon.removeAttribute("title");
        else if (title !== undefined) icon.setAttribute("title", title);
      }
    },
  };
}
