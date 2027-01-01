// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CommandHub,
  type ContextTarget,
  runnableText,
  safeNewTabHref,
} from "@otk/client";
import { copyText, selectionTextAt } from "../clipboard.ts";
import { nativeTextField } from "../keyboard/ownership.ts";
import { type ContentIdentity, TEXT_SNIPPET } from "./content-target.ts";
import type { ContextPoint } from "../components/context-target.ts";
import {
  linkContext,
  linksWithOwner,
  type LinkTarget,
  type OpenLink,
} from "./link-target.ts";

interface TextTarget {
  text: string;
}
interface ImageTarget extends TextTarget {
  name: string;
}
/** Text-field menus belong to the browser, including its spelling/dictionary UI. */
export function nativeTextContext(path: readonly EventTarget[]): boolean {
  return path.some(nativeTextField);
}

/** A selection is the snippet under review, not a second copy/run of its block. */
export function selectedContextTargets(
  targets: ContextTarget[],
  snippet: string,
): ContextTarget[] {
  if (!snippet) return targets;
  const owner = targets.find(({ kind }) =>
    kind === TEXT_SNIPPET || kind === "reply" || kind === "prompt"
  );
  if (!owner || !runnableText({ selection: snippet })) {
    return [{ kind: "selection", data: { text: snippet } }, ...targets];
  }
  const { sessionID, sidecarId } = owner.data as ContentIdentity;
  return [
    { kind: TEXT_SNIPPET, data: { sessionID, sidecarId, snippet } },
    ...targets.filter(({ kind }) => kind !== TEXT_SNIPPET),
  ];
}

/** Browser built-ins are contributed just like feature actions, never dispatched
 * by the menu view. Non-field selections are captured before focus moves. */
export function browserContextTargets(
  path: readonly EventTarget[],
  declared: (element: HTMLElement, point?: ContextPoint) => ContextTarget[] =
    () => [],
  point?: ContextPoint,
): ContextTarget[] {
  if (nativeTextContext(path)) return [];
  const nodes = path.filter((node): node is HTMLElement =>
    node instanceof HTMLElement
  );
  const targets: ContextTarget[] = [];
  const selectedText = selectionTextAt(
    document.getSelection(),
    nodes[0],
    point,
  );
  const images: { index: number; target: ContextTarget }[] = [];
  for (const node of nodes) {
    const bound = declared(node, point);
    if (
      node instanceof HTMLAnchorElement && node.href &&
      !bound.some(({ kind }) => kind === "link")
    ) {
      targets.push(linkContext(node.href));
    }
    if (node instanceof HTMLImageElement && (node.currentSrc || node.src)) {
      images.push({
        index: targets.length,
        target: {
          kind: "image",
          data: {
            text: node.currentSrc || node.src,
            name: node.alt || "Image",
          },
        },
      });
    }
    targets.push(...bound);
  }
  // A declared file target owns its image in the ancestor path.
  if (!targets.some((target) => target.kind === "file")) {
    for (const { index, target } of images.reverse()) {
      targets.splice(index, 0, target);
    }
  }
  return linksWithOwner(selectedContextTargets(targets, selectedText));
}

export function registerBrowserContextCommands(
  commands: CommandHub,
  openLink?: OpenLink,
): () => void {
  const releases: (() => void)[] = [];
  const copy = (target: TextTarget) => copyText(target.text);
  releases.push(commands.register({
    id: "context.selection.copy",
    title: "Copy",
    category: "Editing",
    arguments: { type: "object", properties: { text: { type: "string" } } },
    context: { kind: "selection" },
    enabled: (_ctx, target?: TextTarget) => !!target?.text,
    run: (_ctx, target: TextTarget) => copy(target),
  }));
  releases.push(commands.register({
    id: "context.link.open",
    title: "Open link in new tab",
    category: "Browser",
    arguments: { type: "object", properties: { text: { type: "string" } } },
    context: { kind: "link" },
    enabled: (_ctx, target?: LinkTarget) => !!safeNewTabHref(target?.text),
    run: (_ctx, target: LinkTarget) => {
      const href = safeNewTabHref(target.text);
      if (!href) return;
      if (openLink?.(href, target.owner)) return;
      globalThis.open(href, "_blank", "noopener,noreferrer");
    },
  }));
  releases.push(commands.register({
    id: "context.image.open",
    title: "Open image",
    category: "Browser",
    arguments: {
      type: "object",
      properties: { text: { type: "string" }, name: { type: "string" } },
    },
    context: { kind: "image" },
    enabled: () => commands.enabled("dialog.open", undefined, { id: "image" }),
    run: (_ctx, target: ImageTarget) =>
      commands.run("dialog.open", {
        id: "image",
        input: { name: target.name, url: target.text },
      }),
  }));
  for (
    const [kind, copyTitle] of [["link", "Copy link address"], [
      "image",
      "Copy image address",
    ]]
  ) {
    releases.push(commands.register({
      id: `context.${kind}.copy`,
      title: copyTitle,
      category: "Browser",
      arguments: { type: "object", properties: { text: { type: "string" } } },
      context: { kind },
      run: (_ctx, target: TextTarget) =>
        copyText(target.text, {
          actionLabel: copyTitle,
          target: kind === "link" ? "Link address" : "Image address",
          recovery: kind === "link"
            ? "Hold Shift and right-click the link, then choose Copy link address in the browser's link menu."
            : "Choose Open image, then use the browser's image menu (Shift+right-click) to copy the image address.",
        }),
    }));
  }
  return () => releases.forEach((release) => release());
}
