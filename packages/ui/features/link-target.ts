// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContextTarget,
  type LinkOwner,
  safeNewTabHref,
} from "@otk/client";
import {
  type ContextPoint,
  contextTargets,
} from "../components/context-target.ts";

export interface LinkTarget {
  text: string;
  owner?: LinkOwner;
}
/** Takes a link away from the browser; false leaves it there. */
export type OpenLink = (url: string, owner?: LinkOwner) => boolean;

/** Preserve the chosen destination, not the visible label of the link. */
export function linkContext(text: string): ContextTarget<{ text: string }> {
  return { kind: "link", data: { text } };
}

/** Canvas URLs have a painted hit target but no DOM node for each range. */
export function linkContextAt(
  lookup: (x: number, y: number) => string | undefined,
  point?: ContextPoint,
): ContextTarget<{ text: string }> | undefined {
  const url = point && lookup(point.x, point.y);
  return url ? linkContext(url) : undefined;
}

/** The nearest declared session or project around a link. */
export function linkOwner(
  targets: readonly ContextTarget[],
): LinkOwner | undefined {
  for (const { data } of targets) {
    if (!data || typeof data !== "object") continue;
    const { sidecarId, sessionID, directory } = data as Partial<LinkOwner>;
    if (sidecarId && (sessionID || directory)) {
      return { sidecarId, sessionID, directory };
    }
  }
}

/** A menu command sees only its own target, so a link carries its owner. */
export function linksWithOwner(targets: ContextTarget[]): ContextTarget[] {
  const owner = linkOwner(targets);
  if (!owner) return targets;
  return targets.map((target) =>
    target.kind === "link"
      ? { ...target, data: { ...target.data as LinkTarget, owner } }
      : target
  );
}

type LinkClick = Pick<
  MouseEvent,
  | "defaultPrevented"
  | "button"
  | "ctrlKey"
  | "metaKey"
  | "shiftKey"
  | "altKey"
  | "composedPath"
>;

/** The destination of a plain activation of a new-tab link. Modifier clicks
 * and same-page links stay with the browser. */
export function newTabDestination(event: LinkClick): string | undefined {
  if (
    event.defaultPrevented || event.button !== 0 || event.ctrlKey ||
    event.metaKey || event.shiftKey || event.altKey
  ) return;
  const link = event.composedPath().find((node) =>
    (node as Partial<HTMLAnchorElement>).tagName === "A"
  ) as HTMLAnchorElement | undefined;
  return link?.target === "_blank" ? safeNewTabHref(link.href) : undefined;
}

/** One click handler decides for every new-tab link, whichever view renders it. */
export function newTabLinkHandler(open: OpenLink): (event: Event) => void {
  return function activate(event) {
    const url = newTabDestination(event as MouseEvent);
    if (url && open(url, linkOwner(contextTargets(event.composedPath())))) {
      event.preventDefault();
    }
  };
}
