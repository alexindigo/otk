// SPDX-License-Identifier: LGPL-3.0-only
import { createState, type StateFactory } from "@otk/client";
import { createEffect, createRoot, onCleanup } from "solid-js";
import { acquireViewport, type ViewportPosition } from "./viewport.ts";
import type {
  ScrollRegionControl,
  ScrollRegionGeometry,
} from "./ScrollRegion.tsx";

type PreviewState = {
  width: number;
  height: number;
  scale: number | null;
  tabUrl?: string;
  drag?: { id: number; x: number; y: number; left: number; top: number };
};
/** Zoom changes content extents, not the fixed viewport's box. Observe both
 * through the same scroll owner so geometry and pan admission stay current. */
export function observeImagePreview(
  viewport: HTMLDivElement,
  image: HTMLImageElement,
  acquire: (viewport: HTMLDivElement) => {
    owner: Pick<ViewportPosition, "observe">;
    release(): void;
  } = acquireViewport,
): () => void {
  const lease = acquire(viewport);
  const release = lease.owner.observe(image);
  return () => {
    release();
    lease.release();
  };
}

/** Bind each image's observation to an owned effect, never its unowned DOM ref. */
export function useImagePreviewObservation(
  viewport: () => HTMLDivElement,
  image: () => HTMLImageElement | undefined,
  observe = observeImagePreview,
): void {
  createEffect(image, (node) => {
    if (!node) return;
    // Solid 2's apply phase returns per-run cleanup; onCleanup needs an owner.
    return createRoot((dispose) => {
      onCleanup(observe(viewport(), node));
      return dispose;
    });
  });
}

/** Image-local geometry and browser lifetime; the view binds facts and forwards intents. */
export function createImagePreview(options: {
  image(): HTMLImageElement;
  viewport(): HTMLDivElement;
  name(): string;
  factory?: StateFactory;
}) {
  const binding = (options.factory ?? createState)({ revision: 0 });
  let value: PreviewState = { width: 0, height: 0, scale: null }, source = "";
  let geometry: ScrollRegionGeometry = {
    top: 0,
    height: 0,
    content: 0,
    left: 0,
    width: 0,
    wide: 0,
  };
  let control: ScrollRegionControl | undefined;
  const ready = () =>
    value.width > 0 && value.height > 0 && geometry.width > 0 &&
    geometry.height > 0;
  const update = (patch: Partial<PreviewState>) => {
    value = { ...value, ...patch };
    binding.update((s) => s.revision++);
  };
  const size = (scale: number | null) => update({ scale, drag: undefined });
  return {
    get state() {
      void binding.state.revision;
      return value;
    },
    get ready() {
      void binding.state.revision;
      return ready();
    },
    source(url: string) {
      // The dialog may republish metadata without replacing the image.
      if (url === source) return;
      source = url;
      update({
        width: 0,
        height: 0,
        scale: null,
        drag: undefined,
        tabUrl: /^(https?:|blob:)/.test(url) ? url : undefined,
      });
    },
    loaded() {
      const image = options.image();
      update({ width: image.naturalWidth, height: image.naturalHeight });
    },
    size,
    geometry(next: ScrollRegionGeometry) {
      const before = ready();
      geometry = next;
      if (before !== ready()) binding.update((s) => s.revision++);
    },
    control(next: ScrollRegionControl) {
      control = next;
    },
    scaleBy(step: number) {
      if (!ready()) return;
      const fit = Math.min(
        1,
        geometry.width / value.width,
        geometry.height / value.height,
      );
      size(Math.max(1 / value.width, (value.scale ?? fit) * step));
    },
    startPan(event: PointerEvent) {
      const viewport = options.viewport();
      if (
        value.scale === null || event.button !== 0 ||
        (geometry.wide <= geometry.width && geometry.content <= geometry.height)
      ) return;
      viewport.setPointerCapture(event.pointerId);
      update({
        drag: {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          left: geometry.left,
          top: geometry.top,
        },
      });
    },
    pan(event: PointerEvent) {
      const drag = value.drag;
      if (drag?.id === event.pointerId) {
        control?.scrollTo(
          drag.left + drag.x - event.clientX,
          drag.top + drag.y - event.clientY,
        );
      }
    },
    endPan() {
      update({ drag: undefined });
    },
    openTab() {
      if (!/^data:image\/[^;,]+;base64,/i.test(source)) {
        throw new Error("This image has no browser preview source");
      }
      // Top-level data navigation is blocked. An inert image document needs no
      // Blob URL, timer or dangling URL lifetime; SVG remains an image, not code.
      const tab = globalThis.open("about:blank", "_blank");
      if (!tab) throw new Error("The browser blocked the image tab");
      tab.opener = null;
      const policy = tab.document.createElement("meta");
      policy.httpEquiv = "Content-Security-Policy";
      policy.content = "default-src 'none'; img-src data:";
      tab.document.head.append(policy);
      tab.document.title = options.name();
      const image = tab.document.createElement("img");
      image.src = source;
      image.alt = options.name();
      tab.document.body.replaceChildren(image);
    },
  };
}
