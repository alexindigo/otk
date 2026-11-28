// SPDX-License-Identifier: MIT
/** T3 platform predicate, independent of its application utilities. */
export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function observeResize(
  elements: readonly Element[],
  resize: () => void,
): () => void {
  const observer = new ResizeObserver(resize);
  for (const element of elements) observer.observe(element);
  return () => observer.disconnect();
}

export function terminalTypography(mount: HTMLElement) {
  const style = getComputedStyle(mount);
  return {
    // An unmounted surface has no used font size and cannot paint yet.
    fontSize: parseFloat(style.fontSize) || 1,
    lineHeight: parseFloat(style.lineHeight) || 0,
    ratio: globalThis.devicePixelRatio || 1,
  };
}

type Bounds = Pick<
  DOMRectReadOnly,
  "left" | "top" | "right" | "bottom" | "width" | "height"
>;
type NativeBounds = { getBoundingClientRect(): Bounds };

/** Native layout for one terminal. CSS owns the boxes; Ghostty needs actual
 * pixels for its canvas and for converting pointer positions into PTY cells. */
export function createTerminalLayout(
  mount: Pick<HTMLElement, "clientWidth" | "clientHeight">,
  canvas: NativeBounds,
  scrollbar: NativeBounds,
) {
  // Scroll/drag can move either box without resizing it. Read the live bounds
  // at the input boundary, not from the last resize notification.
  const bounds = (element: NativeBounds) => element.getBoundingClientRect();
  return {
    size: () => ({ width: mount.clientWidth, height: mount.clientHeight }),
    canvasBounds: () => bounds(canvas),
    scrollbarBounds: () => bounds(scrollbar),
  };
}

export function observeTerminalLayout(
  mount: HTMLElement,
  typeProbe: HTMLElement,
  fit: () => void,
): () => void {
  // A text-size change need not change the viewport box.
  return observeResize([mount, typeProbe], fit);
}

/** One cancellable native schedule slot. Clear one-shots before invoking the
 * callback so a reentrant callback can schedule its own next lifetime. */
function scheduledEffect<Handle>(
  start: (run: () => void, delay: number) => Handle,
  stop: (id: Handle) => void,
  repeating = false,
) {
  let id: Handle | undefined;
  const cancel = () => {
    if (id === undefined) return;
    stop(id);
    id = undefined;
  };
  return {
    get active() {
      return id !== undefined;
    },
    cancel,
    schedule(run: () => void, delay = 0) {
      cancel();
      id = start(() => {
        if (!repeating) id = undefined;
        run();
      }, delay);
    },
  };
}

export function terminalTimeout() {
  return scheduledEffect(
    (run, delay) => globalThis.setTimeout(run, delay),
    (id) => globalThis.clearTimeout(id),
  );
}

export function terminalRepeat() {
  return scheduledEffect(
    (run, delay) => globalThis.setInterval(run, delay),
    (id) => globalThis.clearInterval(id),
    true,
  );
}

export function terminalFrame() {
  return scheduledEffect(
    (run) => globalThis.requestAnimationFrame(run),
    (id) => globalThis.cancelAnimationFrame(id),
  );
}

type TerminalEventMap =
  & HTMLElementEventMap
  & MediaQueryListEventMap
  & FontFaceSetEventMap;
type TerminalEvent = {
  [K in keyof TerminalEventMap]: readonly [
    K,
    (event: TerminalEventMap[K]) => void,
    AddEventListenerOptions?,
  ];
}[keyof TerminalEventMap];

function rejectContextMenu(binding: AbortController): TypeError {
  binding.abort();
  return new TypeError("Context menus belong to the shared ContextMenu owner");
}

/** Native keyboard/pointer/metric observations share a release at surface
 * disposal. A changing DPR query can release just its own old subscription. */
export function terminalListeners() {
  const releases = new Set<() => void>();
  return {
    listen(
      target: EventTarget,
      ...events: TerminalEvent[]
    ): () => void {
      const binding = new AbortController();
      for (const [name, handler, options] of events) {
        if (name === "contextmenu") throw rejectContextMenu(binding);
        target.addEventListener(name, handler as EventListener, {
          ...options,
          signal: binding.signal,
        });
      }
      const release = () => {
        if (releases.delete(release)) binding.abort();
      };
      releases.add(release);
      return release;
    },
    release() {
      for (const release of releases) release();
    },
  };
}
