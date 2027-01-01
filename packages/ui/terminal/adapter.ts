// SPDX-License-Identifier: LGPL-3.0-only
import { safeWebUrl, type TerminalMeta, type TerminalSink } from "@otk/client";
import {
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
} from "./ghostty/surface.ts";
import type { ThemeColors } from "../theme/slots.ts";
import type { GhosttyColor, GhosttyTheme } from "./ghostty/core.ts";
import { isTerminalUrl } from "./ghostty/terminal-links.ts";
import {
  bindContextTarget,
  contextMenuAtPoint,
} from "../components/context-target.ts";
import { linkContext, linkContextAt } from "../features/link-target.ts";

type ReplaySurface = Pick<
  GhosttyTerminalSurface,
  "setSharedGrid" | "resetAndWrite" | "write"
>;

/** The only bridge between the client sink and the vendored surface API. */
export function terminalSink(
  surface: ReplaySurface,
  meta: (change: TerminalMeta) => void,
): TerminalSink {
  return {
    reset(cols, rows, checkpoint) {
      surface.setSharedGrid({ cols, rows });
      surface.resetAndWrite(checkpoint);
    },
    resize: (cols, rows) => surface.setSharedGrid({ cols, rows }),
    write: (bytes) => surface.write(bytes),
    meta,
  };
}

/** Surface input reaches the attachment, never the core's writer. */
export function terminalInput(
  input: (bytes: Uint8Array, origin: "user" | "program") => void,
): GhosttyTerminalSurfaceOptions["onData"] {
  const encoder = new TextEncoder();
  return (data, origin) =>
    input(typeof data === "string" ? encoder.encode(data) : data, origin);
}

function rgb(hex: string): GhosttyColor {
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}
export function terminalTheme(colors: ThemeColors): GhosttyTheme {
  return {
    background: rgb(colors["bg-side"]),
    foreground: rgb(colors.fg),
    cursor: rgb(colors["accent-text"]),
    selectionBackground: colors.selected,
  };
}
export interface TerminalRenderer {
  sink: TerminalSink;
  visible(value: boolean): void;
  theme(colors: ThemeColors): void;
  focus(): void;
  paste(text: string): void;
  submit(): void;
  erase(count: number): void;
  bracketedPaste(): boolean;
  selection(): string;
  linkAt(x: number, y: number): string | undefined;
  dispose(): void;
}
/** Open the shared link action menu (copy / open in new tab) instead of navigating directly. */
export function openTerminalLinkMenu(
  mount: Pick<HTMLElement, "dispatchEvent">,
  text: string,
  point: { clientX: number; clientY: number },
): boolean {
  if (!safeWebUrl(text)) return false;
  contextMenuAtPoint(mount, point.clientX, point.clientY);
  return true;
}

export interface TerminalLinkTargetBinding {
  activate(text: string, point: { clientX: number; clientY: number }): boolean;
  release(): void;
}

/** Bind link context resolution for both right-click and left-click link activation. */
export function bindTerminalLinkTarget(
  element: HTMLElement,
  lookup: (x: number, y: number) => string | undefined,
): TerminalLinkTargetBinding {
  let activated: { url: string; x: number; y: number } | undefined;
  const safeLookup = (x: number, y: number) => safeWebUrl(lookup(x, y));
  const release = bindContextTarget(element, function terminalLink(point) {
    if (
      activated && point &&
      point.x === activated.x && point.y === activated.y
    ) {
      const { url } = activated;
      activated = undefined;
      return linkContext(url);
    }
    return linkContextAt(safeLookup, point);
  });
  return {
    activate(
      text: string,
      point: { clientX: number; clientY: number },
    ): boolean {
      const url = safeWebUrl(text);
      if (!url) return false;
      activated = { url, x: point.clientX, y: point.clientY };
      contextMenuAtPoint(element, point.clientX, point.clientY);
      return true;
    },
    release() {
      activated = undefined;
      release();
    },
  };
}

export async function createTerminalRenderer(
  mount: HTMLElement,
  ports: {
    colors: ThemeColors;
    input(bytes: Uint8Array, origin: "user" | "program"): void;
    resize(cols: number, rows: number): void;
    selection(text: string): void;
    meta(change: TerminalMeta): void;
    activateLink?(text: string, event: MouseEvent): void;
  },
): Promise<TerminalRenderer> {
  const owner: { surface?: GhosttyTerminalSurface } = {};
  const active = await GhosttyTerminalSurface.create(mount, {
    theme: terminalTheme(ports.colors),
    visible: false,
    fontFamily: '"IBM Plex Mono"',
    onData: terminalInput(ports.input),
    onResize: ports.resize,
    onSelectionChange: () =>
      ports.selection(owner.surface?.getSelection() ?? ""),
    beforeKey: () => true,
    canActivateLink: isTerminalUrl,
    onLinkActivate: (text, event) => {
      if (ports.activateLink) ports.activateLink(text, event);
      else openTerminalLinkMenu(mount, text, event);
    },
  });
  owner.surface = active;
  return {
    sink: terminalSink(active, ports.meta),
    visible: (value) => active.setVisible(value),
    theme: (colors) => active.setTheme(terminalTheme(colors)),
    focus: () => active.focus(),
    paste: (text) => active.paste(text),
    submit: () => active.submit(),
    erase: (count) => active.erase(count),
    bracketedPaste: () => active.bracketedPaste(),
    selection: () => active.getSelection(),
    linkAt: (x, y) => active.linkTextAt(x, y),
    dispose: () => active.dispose(),
  };
}
