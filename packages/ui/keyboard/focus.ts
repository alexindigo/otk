// SPDX-License-Identifier: LGPL-3.0-only
import { nativeTextField } from "./ownership.ts";

export type FocusOptions = globalThis.FocusOptions & { focusVisible?: boolean };
export type FocusModality = "pointer" | "keyboard";
export type SelectionFocusGroup = "project" | "tab" | "session" | "crumb";
type FocusHome = () => { element: HTMLElement; toEnd(): void } | undefined;
export type ComposerFocusEvent =
  | "ready"
  | "pick"
  | "send"
  | "attach-closed"
  | "join"
  | "takeover-closed"
  | "terminal-add"
  | "draft-edit"
  | "explicit";

export function canFocus(
  node: HTMLElement | null | undefined,
): node is HTMLElement {
  return !!node?.isConnected && !node.closest("[inert], :disabled") &&
    node.checkVisibility({ visibilityProperty: true });
}

/** A laid-out control can participate in native menu/disclosure focus. */
export function hasLayoutBox(element: HTMLElement): boolean {
  return element.getClientRects().length !== 0;
}

/** Native activeElement settles after blur/disconnect and synchronous focus return. */
export function afterFocusChange(
  doc: Document,
  read: (active: Element | null) => void,
): void {
  afterFocusLayout(() => read(doc.activeElement));
}

export function focusControl(
  node: HTMLElement | null | undefined,
  options?: FocusOptions,
) {
  if (!canFocus(node)) return false;
  node.focus(options);
  return node.ownerDocument.activeElement === node;
}

/** Let the current render publish replacement controls before returning focus. */
export function afterFocusLayout(apply: () => void): void {
  queueMicrotask(apply);
}

type SelectionItem = {
  group: SelectionFocusGroup;
  selected(): boolean;
  home(): HTMLElement | undefined;
};

export interface FocusOwner {
  modality(): FocusModality | undefined;
  home(target: FocusHome): () => void;
  composer(event: ComposerFocusEvent, home?: FocusHome): void;
  repaint(previous: HTMLElement, apply: () => void): void;
  surfaceClosed(
    origin: HTMLElement | null | undefined,
    fallback: boolean,
    options?: FocusOptions,
    releasedFocus?: boolean,
  ): void;
  takeoverOpened(home: () => HTMLElement | undefined): void;
  item(root: HTMLElement, item: SelectionItem): () => void;
  returnLease(focusVisible?: boolean): (
    target: HTMLElement | undefined,
    origin: HTMLElement | undefined,
  ) => void;
  navigationChanged(): void;
  start(target: Document, hasSession?: () => boolean): () => void;
}

/** One shell lifetime owns focus handoff and lends conditional return leases. */
export function createFocusOwner(): FocusOwner {
  const items = new Map<HTMLElement, SelectionItem>();
  let doc: Document | undefined;
  let modality: FocusModality | undefined;
  let home: FocusHome | undefined;
  let revision = 0;
  let interaction = 0;
  let pending: {
    event: ComposerFocusEvent | "navigation" | "window" | "surface";
    home?: FocusHome;
    revision: number;
    interaction: number;
    from: Element | null | undefined;
  } | undefined;
  let previous: {
    control: WeakRef<HTMLElement>;
    root?: WeakRef<HTMLElement>;
    item?: SelectionItem;
    visible: boolean;
  } | undefined;
  const find = (control: HTMLElement) => {
    for (
      let node: HTMLElement | null = control;
      node;
      node = node.parentElement
    ) {
      const item = items.get(node);
      if (item) return { root: new WeakRef(node), item };
    }
  };
  const remember = (control: HTMLElement) => {
    previous = {
      control: new WeakRef(control),
      ...find(control),
      visible: control.matches(":focus-visible"),
    };
  };
  const empty = (node: Element | null | undefined) =>
    !node || node === doc?.body || node === doc?.documentElement;
  const protectedFocus = () =>
    doc?.querySelector(
      "dialog[open], :popover-open:not(.otk-popover-tooltip)",
    ) ||
    doc?.getSelection()?.isCollapsed === false;
  const focusComposer = () => {
    const composer = home?.();
    if (!composer) return false;
    if (doc?.activeElement === composer.element) return true;
    if (!focusControl(composer.element, { preventScroll: true })) return false;
    composer.toEnd();
    return true;
  };
  const foreground = () => doc?.hasFocus() && doc.visibilityState === "visible";
  const tryComposer = () => {
    const intent = pending;
    if (!intent || !doc) return;
    if (
      intent.revision !== revision || intent.interaction !== interaction ||
      (intent.home && intent.home !== home)
    ) {
      pending = undefined;
      return;
    }
    if (!foreground() || protectedFocus()) return;
    const active = doc.activeElement;
    if (active !== home?.()?.element && nativeTextField(active)) {
      pending = undefined;
      return;
    }
    const allowed = empty(active) || active === home?.()?.element ||
      (intent.event === "navigation"
        ? modality === "pointer" && !!find(active as HTMLElement)
        : !["ready", "window"].includes(intent.event) &&
          active === intent.from);
    if (!allowed) {
      pending = undefined;
      return;
    }
    if (focusComposer()) pending = undefined;
  };
  const request = (
    event: NonNullable<typeof pending>["event"],
    target?: FocusHome,
  ) => {
    if (target && target !== home) return;
    if (event !== "ready" || !pending) {
      pending = {
        event,
        home: target,
        revision,
        interaction,
        from: doc?.activeElement,
      };
    }
    afterFocusLayout(tryComposer);
  };
  return {
    modality: () => modality,
    home(target: FocusHome) {
      home = target;
      return () => {
        if (home === target) home = undefined;
        if (pending?.home === target) pending = undefined;
      };
    },
    composer: request,
    repaint(prior, apply) {
      if (doc?.activeElement !== prior) return;
      const current = interaction, view = revision;
      afterFocusLayout(() => {
        const target = home?.();
        if (
          current !== interaction || view !== revision || !foreground() ||
          protectedFocus() || !target || (!empty(doc?.activeElement) &&
            doc?.activeElement !== target.element)
        ) return;
        if (focusControl(target.element, { preventScroll: true })) apply();
      });
    },
    surfaceClosed(origin, fallback, options, releasedFocus) {
      // Hiding a native popover can synchronously restore its own previously
      // focused field. That is still the closing surface's handoff, not a
      // newer independent text target.
      // A palette-opened picker can also be open while the composer retains
      // focus after the palette closes. Dismissing the picker still returns
      // to its trigger; only independent editors veto the handoff.
      const active = doc?.activeElement ?? null;
      if (
        !releasedFocus && nativeTextField(active) && active !== origin &&
        active !== home?.()?.element
      ) return;
      if (!focusControl(origin, options) && fallback) request("surface");
    },
    takeoverOpened(target) {
      const current = interaction, view = revision;
      afterFocusLayout(() => {
        if (
          current !== interaction || view !== revision || !foreground() ||
          protectedFocus()
        ) return;
        const active = doc?.activeElement;
        if (
          nativeTextField(active ?? null) && canFocus(active as HTMLElement)
        ) return;
        focusControl(target(), { preventScroll: true, focusVisible: false });
      });
    },
    item(root: HTMLElement, item: SelectionItem) {
      items.set(root, item);
      return () => {
        if (items.get(root) === item) items.delete(root);
      };
    },
    returnLease(focusVisible = modality === "keyboard") {
      const captured = revision;
      return (
        target: HTMLElement | undefined,
        origin: HTMLElement | undefined,
      ) => {
        if (!origin || captured !== revision || !doc || protectedFocus()) {
          return;
        }
        const active = doc.activeElement;
        const last = previous?.control.deref();
        const ownsFocus = active && origin.contains(active);
        const ownsRetiredFocus = empty(active) &&
          (previous?.root?.deref() === origin ||
            !!last && origin.contains(last));
        if (ownsFocus || ownsRetiredFocus) {
          focusControl(target, { preventScroll: true, focusVisible });
        }
      };
    },
    navigationChanged() {
      const current = ++revision;
      pending = undefined;
      // Resolve the live controls after the accepted selection has rendered.
      if (!doc) return;
      afterFocusChange(doc, (active) => {
        if (current !== revision || !doc || protectedFocus()) return;
        const last = previous?.control.deref();
        const retired = empty(active) && !!last && !last.isConnected;
        const item = active instanceof HTMLElement && !empty(active)
          ? find(active)?.item
          : retired
          ? previous?.item
          : undefined;
        if (nativeTextField(active)) return;
        if (!item || (modality !== "keyboard" && item.group !== "project")) {
          request("navigation");
          return;
        }
        if (!retired && item.selected()) return;
        const focusVisible = previous?.visible && modality !== "pointer";
        for (const candidate of items.values()) {
          if (
            candidate.group === item.group && candidate.selected() &&
            focusControl(candidate.home(), { focusVisible })
          ) return;
        }
        request("navigation");
      });
    },
    start(target: Document, hasSession?: () => boolean) {
      doc = target;
      const window = target.defaultView;
      let frame: number | undefined, task: number | undefined;
      let pressed: number | undefined;
      const cancelRestore = () => {
        if (frame !== undefined) window?.cancelAnimationFrame(frame);
        if (task !== undefined) window?.clearTimeout(task);
        frame = task = undefined;
      };
      const pointer = (event: PointerEvent) => {
        interaction++;
        modality = "pointer";
        pressed = event.pointerId;
        cancelRestore();
      };
      const release = (event: PointerEvent) => {
        if (event.pointerId === pressed) pressed = undefined;
      };
      const keyboard = (event: KeyboardEvent) => {
        if (
          !event.isComposing &&
          !["Alt", "Control", "Meta", "Shift"].includes(event.key)
        ) {
          interaction++;
          modality = "keyboard";
        }
      };
      const focusin = (event: FocusEvent) => {
        if (event.target instanceof HTMLElement && !empty(event.target)) {
          remember(event.target);
        }
      };
      const canRestore = () =>
        pressed === undefined && target.hasFocus() &&
        target.visibilityState === "visible" && hasSession?.() &&
        empty(target.activeElement) && !protectedFocus();
      const restore = () => {
        task = undefined;
        if (!canRestore()) return;
        const last = previous?.control.deref();
        if (last && nativeTextField(last) && canFocus(last)) {
          if (
            (last instanceof HTMLInputElement ||
              last instanceof HTMLTextAreaElement) &&
            last.selectionStart !== last.selectionEnd
          ) return;
          if (
            last !== home?.()?.element &&
            focusControl(last, { preventScroll: true })
          ) {
            return;
          }
        }
        request("window");
      };
      const reactivate = () => {
        cancelRestore();
        if (!window || !canRestore()) return;
        // Visibility can return without focus, and the focus event can precede
        // the press that activated the window. Yield a rendering opportunity
        // and a task; a pointer that arrives first owns its native default.
        frame = window.requestAnimationFrame(() => {
          frame = undefined;
          task = window.setTimeout(restore, 0);
        });
      };
      const deactivate = () => {
        pressed = undefined;
        cancelRestore();
      };
      if (
        target.activeElement instanceof HTMLElement &&
        !empty(target.activeElement)
      ) {
        remember(target.activeElement);
      }
      target.addEventListener("pointerdown", pointer, true);
      target.addEventListener("keydown", keyboard, true);
      target.addEventListener("focusin", focusin, true);
      if (hasSession) {
        target.addEventListener("pointerup", release, true);
        target.addEventListener("pointercancel", release, true);
        target.addEventListener("visibilitychange", reactivate);
        window?.addEventListener("focus", reactivate);
        window?.addEventListener("blur", deactivate);
      }
      if (pending) afterFocusLayout(tryComposer);
      return () => {
        target.removeEventListener("pointerdown", pointer, true);
        target.removeEventListener("keydown", keyboard, true);
        target.removeEventListener("focusin", focusin, true);
        target.removeEventListener("pointerup", release, true);
        target.removeEventListener("pointercancel", release, true);
        target.removeEventListener("visibilitychange", reactivate);
        window?.removeEventListener("focus", reactivate);
        window?.removeEventListener("blur", deactivate);
        deactivate();
        doc = undefined;
        previous = undefined;
        pending = undefined;
        modality = undefined;
        revision++;
      };
    },
  };
}
