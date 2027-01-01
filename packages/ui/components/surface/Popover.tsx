// SPDX-License-Identifier: LGPL-3.0-only
import "./Popover.css" with { type: "text" };
import { unsettled, type UnsettledPaint } from "../Unsettled.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { type ComponentProps, Portal } from "@solidjs/web";
import { nativeAttributes } from "../native-attributes.ts";
import { ownedCommand, useCommandPorts } from "../../keyboard/context.tsx";
import Surface, { type SurfaceScroll } from "./Surface.tsx";
import { selection } from "../selection.ts";
import { hoverIntent } from "../hover-intent.ts";
import {
  afterFocusChange,
  afterFocusLayout,
  focusControl,
} from "../../keyboard/focus.ts";
import { type factHelp, tooltip } from "../tooltip.ts";
import { type DisclosureCause, SurfaceDisclosure } from "../Disclosure.tsx";
import { placeHelp } from "./help-placement.ts";

export type PopoverOpenReason = "pointer" | "keyboard";
export interface PopoverControl {
  expanded(): boolean;
  open(
    anchor?: PopoverAnchor,
    reason?: PopoverOpenReason,
  ): void;
  /** Transfer an open passive surface without toggling the native popover. */
  update(anchor?: PopoverAnchor): boolean;
  close(restore?: false | (() => void), reason?: PopoverOpenReason): void;
  contains(target: Node): boolean;
  /** Notify the retained origin that its captured action was activated. */
  activateOrigin?(): void;
}
export type ElementCornerAnchor = {
  origin: HTMLElement;
  returnTo?: HTMLElement;
} & ({ bottomRight: HTMLElement } | { bottomLeft: HTMLElement });
export interface PointAnchor {
  x: number;
  y: number;
  width?: number;
  height?: number;
  origin: HTMLElement;
  returnTo?: HTMLElement | null;
  focus?(): void;
}
export type PopoverAnchor = PointAnchor | ElementCornerAnchor;

/** Snapshot a native element once for element-anchored menus. */
export function anchorBounds(origin: HTMLElement): DOMRect {
  return origin.getBoundingClientRect();
}

function helpAnchorBox(anchor?: PointAnchor) {
  return anchor
    ? {
      x: anchor.x,
      y: anchor.y,
      width: anchor.width ?? 0,
      height: anchor.height ?? 0,
    }
    : undefined;
}

function resolvePopoverAnchor(anchor?: PopoverAnchor): PointAnchor | undefined {
  if (!anchor || "x" in anchor) return anchor;
  const rightAligned = "bottomRight" in anchor;
  const { left, right, bottom } = anchorBounds(
    rightAligned ? anchor.bottomRight : anchor.bottomLeft,
  );
  return {
    x: rightAligned ? right : left,
    y: bottom,
    origin: anchor.origin,
    returnTo: anchor.returnTo,
  };
}

export const POPOVER_BOUNDS = "otk-popover-bounds";
export const POPOVER_BLOCK_START = "otk-popover-block-start";
export const POPOVER_BLOCK_CLEARANCE = "otk-popover-block-clearance";

type Layer = {
  panel: HTMLElement;
  origin?: HTMLElement;
  kind: "interactive" | "passive";
  dismiss(): void;
};
const documents = new WeakMap<Document, {
  layers: Set<Layer>;
  cancelHelp: Set<() => void>;
}>();
function layerOwner(document: Document) {
  let owner = documents.get(document);
  if (!owner) {
    owner = { layers: new Set(), cancelHelp: new Set() };
    documents.set(document, owner);
  }
  return owner;
}

export function canShowHelp(origin: HTMLElement): boolean {
  return origin.isConnected &&
    ![...layerOwner(origin.ownerDocument).layers].some((layer) =>
      layer.kind === "interactive"
    );
}

export function cancelHelpOnOpen(document: Document, cancel: () => void) {
  const { cancelHelp } = layerOwner(document);
  cancelHelp.add(cancel);
  return () => {
    cancelHelp.delete(cancel);
  };
}

/** Native beforetoggle is the common edge for trigger, point and control opens. */
function beforePopoverOpens(event: ToggleEvent, layer: Layer) {
  const { layers, cancelHelp } = layerOwner(layer.panel.ownerDocument);
  if (layer.kind === "passive" && !canShowHelp(layer.origin ?? layer.panel)) {
    event.preventDefault();
    return;
  }
  layers.add(layer);
  if (layer.kind === "interactive") {
    // Fence reentrant focus/hover before retiring intent and visible passive layers.
    for (const cancel of cancelHelp) cancel();
    for (const previous of layers) {
      if (previous.kind === "passive") previous.dismiss();
    }
  }
  return () => {
    layers.delete(layer);
  };
}

const rootClass = (extra?: string) => `otk-popover ${extra ?? ""}`;
const triggerClass = (extra?: string) =>
  ["otk-popover-trigger", extra].filter(Boolean).join(" ");

/** Inert sizing uses the same boxes without creating an anchored surface. */
export function PopoverFace(
  props: { class?: string; triggerClass?: string; children: Element },
): Element {
  return (
    <span class={rootClass(props.class)}>
      <span class={triggerClass(props.triggerClass)}>{props.children}</span>
    </span>
  );
}

/** Native top-layer dismissal and anchoring belong here, never to content. */
export default function Popover(props: {
  label: string;
  triggerLabel?: string;
  busy?: boolean;
  description?: string;
  tooltip?: string;
  /** Passive Popover used only by the shared action-help host. */
  tooltipOnly?: boolean;
  helpPlacement?: "clear-of-controls";
  applied?: string;
  triggerColor?: string;
  trigger?: Element;
  /** Caller-owned style on the trigger, without selecting its internal wrapper. */
  triggerClass?: string;
  triggerOn?: boolean;
  triggerUnsettled?: UnsettledPaint;
  triggerAttributes?:
    & Pick<
      ComponentProps<"button">,
      "name" | "aria-describedby" | "aria-invalid"
    >
    & Partial<ReturnType<typeof factHelp>>;
  title?: string;
  titleAction?: Element;
  size?: "wide" | "content" | "fit" | "picker";
  place?: "bounds-end" | "beside" | "row";
  /** Optional named CSS anchor, independent of the initiating control. */
  anchorName?: string;
  restoreOnLightDismiss?: boolean;
  density?: "menu";
  scroll?: SurfaceScroll;
  class?: string;
  dismissOnAction?: boolean;
  /** Non-modal detail previews, available on hover and keyboard focus. */
  preview?: boolean;
  /** A preview can describe a real navigation link instead of a button. */
  href?: string;
  panelRole?: "tooltip";
  /** Text users copy when the entire presented value is selected. */
  copySource?: string;
  /** An entity trigger can navigate while retaining the shared preview owner. */
  onActivate?(): void;
  /** Click retains a preview until explicit/outside dismissal. */
  pinOnClick?: boolean;
  control?(control: PopoverControl): void;
  /** Optional consumer-owned intent. Popover still owns native anchoring and dismissal. */
  openIntent?: {
    readonly reason?: PopoverOpenReason;
    request(reason: PopoverOpenReason): void;
    dismiss(): void;
  };
  onOpen?(reason: PopoverOpenReason): void;
  onClose?(): void;
  children: Element;
}): Element {
  const anchor = `--otk-popover-${
    createUniqueId().replace(/[^a-zA-Z0-9-]/g, "")
  }`;
  const [open, setOpen] = createSignal(false);
  const [point, setPoint] = createSignal<PointAnchor>();
  const [root, setRoot] = createSignal<HTMLElement>();
  const [request, setRequest] = createSignal<
    { host: HTMLElement; origin?: HTMLElement }
  >();
  const host = createMemo(() => request()?.host ?? root());
  let invocation = 0;
  let openedBy: PopoverOpenReason = "keyboard";
  let active = false;
  let pinned = false;
  let panel!: HTMLDivElement, face!: HTMLDivElement, trigger!: HTMLElement;
  let previewFocus: HTMLElement | undefined;
  let restoringFocus = false;
  let hover: ReturnType<typeof hoverIntent> | undefined;
  let releaseHoverPanel: (() => void) | undefined;
  let releaseLayer: (() => void) | undefined;
  let stopWatching: (() => void) | undefined;
  let currentOrigin: HTMLElement | undefined;
  let releaseOrigin: (() => void)[] = [];
  let activateOrigin: (() => void)[] = [];
  const ports = useCommandPorts(), closeId = `${anchor}.close`;
  const release = () => {
    invocation++;
    releaseLayer?.();
    releaseLayer = undefined;
    hover?.cancel();
    releaseHoverPanel?.();
    releaseHoverPanel = undefined;
    stopWatching?.();
    stopWatching = undefined;
    currentOrigin = undefined;
    const notify = active;
    active = false;
    pinned = false;
    setOpen(false);
    setPoint(undefined);
    setRequest(undefined);
    previewFocus = undefined;
    const retained = releaseOrigin;
    releaseOrigin = [];
    activateOrigin = [];
    // Dismissal's synchronous focus return owns the row before its surface pin ends.
    afterFocusChange(document, () => {
      for (const release of retained) release();
    });
    if (notify) {
      props.openIntent?.dismiss();
      props.onClose?.();
    }
  };
  onCleanup(release);
  const dismiss = (
    restore?: false | (() => void),
    reason = ports.keyboard?.focusOwner.modality() ?? openedBy,
  ) => {
    const placement = point();
    const { focus: returnToInput } = placement ?? {};
    const origin = placement
      ? placement.returnTo
      : props.preview && previewFocus?.isConnected
      ? previewFocus
      : trigger;
    const ownedFocus = panel?.contains(document.activeElement) ?? false;
    restoringFocus = true;
    try {
      panel?.hidePopover();
      release();
      if (restore !== false) {
        const callback = restore ?? returnToInput;
        if (callback) callback();
        else {
          const options = { focusVisible: reason === "keyboard" };
          if (ports.keyboard) {
            ports.keyboard.focusOwner.surfaceClosed(
              origin,
              options,
              ownedFocus,
            );
          } else focusControl(origin, options);
        }
      } else if (!props.tooltipOnly) {
        ports.keyboard?.focusOwner.surfaceClosed(undefined);
      }
    } finally {
      restoringFocus = false;
    }
  };
  const preview = (reason: PopoverOpenReason) => {
    if (!props.preview || restoringFocus) return;
    if (reason === "keyboard") previewFocus = trigger;
    if (panel.matches(":popover-open")) return;
    if (reason === "pointer") {
      previewFocus = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    }
    show(undefined, reason);
  };
  function update(anchor?: PopoverAnchor): boolean {
    if (
      !props.tooltipOnly || !active || !panel?.isConnected ||
      !panel.matches(":popover-open")
    ) return false;
    const at = resolvePopoverAnchor(anchor);
    const origin = at?.origin ?? trigger;
    const nextHost = origin?.closest<HTMLDialogElement>("dialog:modal") ??
      root();
    if (!origin?.isConnected || nextHost !== host()) return false;
    const current = ++invocation;
    setPoint(at);
    setRequest({ host: nextHost!, origin });
    currentOrigin = origin;
    onSettled(() => {
      if (current !== invocation) return;
      if (
        !panel.isConnected || !origin.isConnected ||
        (props.helpPlacement &&
          !placeHelp(panel, origin, face, helpAnchorBox(at)))
      ) dismiss(false);
    });
    return true;
  }
  const show = (
    anchor?: PopoverAnchor,
    reason: PopoverOpenReason = "keyboard",
  ) => {
    const at = resolvePopoverAnchor(anchor);
    hover?.cancel();
    openedBy = reason;
    const origin = at?.origin ?? trigger;
    currentOrigin = origin;
    for (const release of releaseOrigin) release();
    releaseOrigin = [];
    activateOrigin = [];
    if (!props.tooltipOnly) {
      origin?.dispatchEvent(
        new CustomEvent("otk-context-retain", {
          bubbles: true,
          detail: { release: releaseOrigin, activate: activateOrigin },
        }),
      );
    }
    setPoint(at);
    const next = {
      host: origin?.closest<HTMLDialogElement>("dialog:modal") ?? root()!,
      origin,
    };
    const current = ++invocation;
    active = true;
    setRequest(next);
    // Resolve the host once per show. Portal owns the move; native showing waits
    // for that render. The panel/children remain stable when the host is stable.
    onSettled(() => {
      if (current !== invocation) return;
      if (
        !panel.isConnected || panel.parentElement !== next.host ||
        (origin && !origin.isConnected)
      ) {
        release();
        return;
      }
      panel.showPopover({ source: next.origin });
      if (current !== invocation) return;
      if (!panel.matches(":popover-open")) {
        release();
        return;
      }
      if (
        props.helpPlacement &&
        (!origin || !placeHelp(panel, origin, face, helpAnchorBox(at)))
      ) {
        dismiss(false);
        return;
      }
      releaseHoverPanel?.();
      releaseHoverPanel = hover?.retain(panel);
      stopWatching?.();
      const element = panel;
      const detached = new MutationObserver(() => {
        if (element !== panel) return;
        if (!element.isConnected) release();
        else if (currentOrigin && !currentOrigin.isConnected) dismiss(false);
      });
      detached.observe(document, { childList: true, subtree: true });
      // The optional application dispatcher owns Escape when injected. Isolated
      // consumers use this same Popover close owner, not a Menu key handler.
      const escape = (event: KeyboardEvent) => {
        if (
          event.key !== "Escape" || event.repeat || event.isComposing ||
          event.defaultPrevented || !element.matches(":popover-open")
        ) return;
        event.preventDefault();
        event.stopPropagation();
        dismiss(undefined, "keyboard");
      };
      if (!props.tooltipOnly && !ports.keyboard) {
        document.addEventListener("keydown", escape, true);
      }
      stopWatching = () => {
        detached.disconnect();
        if (!props.tooltipOnly && !ports.keyboard) {
          document.removeEventListener("keydown", escape, true);
        }
      };
      // Native toggle arrives in a later task. Notify the consumer now so
      // it can mount contents before the first paint of the open popover.
      if (current === invocation && panel.matches(":popover-open")) {
        setOpen(true);
        props.onOpen?.(openedBy);
      }
    });
  };
  createEffect(() => props.openIntent?.reason, (reason) => {
    if (reason && !active) show(undefined, reason);
    else if (!reason && active && props.openIntent) dismiss(false);
  });
  onSettled(() => {
    if (props.tooltipOnly || !props.preview) return;
    hover = hoverIntent(root()!, {
      open: preview,
      closeOn: props.place === "row" ? "preview-leave" : undefined,
      close: () => {
        if (props.preview && (props.place === "row" || !pinned)) {
          panel.hidePopover();
        }
      },
    });
    return () => hover?.dispose();
  });
  props.control?.({
    expanded: open,
    open: show,
    update,
    close: dismiss,
    activateOrigin: () => {
      const callbacks = activateOrigin;
      activateOrigin = [];
      for (const activate of callbacks) activate();
    },
    contains: (target) =>
      panel?.matches(":popover-open") && panel.contains(target),
  });
  if (!props.tooltipOnly) {
    ownedCommand(ports, {
      id: closeId,
      title: `Close ${props.label}`,
      category: "Controls",
      userFacing: false,
      run: () => dismiss(undefined, "keyboard"),
    });
    onSettled(() =>
      ports.keyboard?.layer(closeId, () => panel.matches(":popover-open"), 31)
    );
  }
  const triggerLabel = () =>
    `${props.triggerLabel ?? props.label}${
      props.applied ? `, ${props.applied}` : ""
    }`;
  let pointerDown: { x: number; y: number } | undefined;
  let pointerMoved = false;
  const triggerNative = nativeAttributes(() => ({
    ...props.triggerAttributes,
    onClick: activate,
    onPointerDown: (event: PointerEvent) => {
      openedBy = "pointer";
      pointerDown = { x: event.clientX, y: event.clientY };
      pointerMoved = false;
    },
    onPointerUp: (event: PointerEvent) => {
      // Click rounds coordinates; compare the two pointer events instead.
      pointerMoved = !!pointerDown &&
        (event.clientX !== pointerDown.x || event.clientY !== pointerDown.y);
    },
    onKeyDown: () => {
      openedBy = "keyboard";
    },
  }));
  const triggerFacts = nativeAttributes(() => props.triggerAttributes ?? {});
  function draggingSelection(): boolean {
    const selected = document.getSelection();
    if (
      !selected || selected.isCollapsed || !selected.containsNode(trigger, true)
    ) {
      return false;
    }
    // A projected source is selected as a whole even on an ordinary click.
    // Only selection extending beyond that atom can veto activation.
    const source = props.copySource === undefined ? undefined : root();
    if (!source) return true;
    const bounds = document.createRange();
    bounds.selectNode(source);
    for (let i = 0; i < selected.rangeCount; i++) {
      const range = selected.getRangeAt(i);
      if (!range.intersectsNode(source)) continue;
      // Native selection may end at offset 0 of the next text node. An
      // endpoint outside the source does not itself select any outside text.
      if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
        const before = range.cloneRange();
        before.setEnd(bounds.startContainer, bounds.startOffset);
        if (before.toString()) return true;
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
        const after = range.cloneRange();
        after.setStart(bounds.endContainer, bounds.endOffset);
        if (after.toString()) return true;
      }
    }
    return false;
  }
  function activate(event: MouseEvent) {
    if (props.href) {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        return;
      }
      if (event.detail && pointerMoved && draggingSelection()) {
        event.preventDefault();
        return;
      }
    }
    event.preventDefault();
    const reason = event.detail ? "pointer" : "keyboard";
    if (props.onActivate) {
      const action = props.onActivate;
      dismiss(undefined, reason);
      action();
    }
  }
  const popupPort = {
    get expanded() {
      return open();
    },
    target: anchor,
    setExpanded(expanded: boolean, cause: DisclosureCause) {
      const reason = cause === "pointer" ? "pointer" : "keyboard";
      if (props.onActivate) {
        dismiss(undefined, reason);
        props.onActivate();
      } else if (props.pinOnClick && !pinned) {
        pinned = true;
        if (!active) show(undefined, reason);
      } else if (!expanded || active) dismiss(undefined, reason);
      else if (props.openIntent) props.openIntent.request(reason);
      else show(undefined, reason);
    },
  };
  const hint = () =>
    [props.tooltip, props.description].filter(Boolean).join(" ");
  const faceStyle = () => ({
    "anchor-name": point() || props.anchorName ? undefined : anchor,
    "--control-color": props.triggerColor,
    ...unsettled(props.triggerUnsettled)?.style,
  });
  return (
    <span
      class={props.tooltipOnly ? "otk-tooltip-host" : rootClass(props.class)}
      ref={setRoot}
      data-copy-source={props.copySource}
      data-open={String(open())}
    >
      <Show when={props.trigger !== undefined}>
        <Show
          when={props.href}
          fallback={
            <SurfaceDisclosure
              mode="popup"
              port={popupPort}
              label={triggerLabel()}
              hint={hint()}
              attributes={triggerFacts.attributes}
              class={triggerClass(
                `${props.triggerClass ?? ""} ${
                  unsettled(props.triggerUnsettled)?.class ?? ""
                }`,
              )}
              ref={(element) => {
                trigger = element;
                triggerFacts.ref(element);
              }}
              face={{
                name: props.triggerAttributes?.name,
                "aria-invalid": props.triggerAttributes?.["aria-invalid"],
                "aria-describedby": props.preview
                  ? anchor
                  : props.triggerAttributes?.["aria-describedby"],
                applied: !!props.applied,
                busy: !!unsettled(props.triggerUnsettled) || props.busy,
                on: props.triggerOn,
                preview: props.preview,
                style: faceStyle(),
              }}
            >
              {props.trigger}
            </SurfaceDisclosure>
          }
        >
          <a
            href={props.href}
            draggable={false}
            {...tooltip(hint(), props.preview)}
            {...triggerNative.attributes}
            {...selection({
              kind: "candidate",
              selected: false,
              applied: !!props.applied,
              class: triggerClass(props.triggerClass),
            })}
            aria-label={triggerLabel()}
            aria-describedby={props.preview
              ? anchor
              : props.triggerAttributes?.["aria-describedby"]}
            style={faceStyle()}
            ref={(element) => {
              trigger = element;
              triggerNative.ref(element);
            }}
          >
            {props.trigger}
          </a>
        </Show>
      </Show>
      <Show when={root()}>
        <Portal mount={host()!}>
          <Show when={point()}>
            <span
              aria-hidden="true"
              class="otk-popover-anchor"
              style={{
                "anchor-name": anchor,
                left: `${point()!.x}px`,
                top: `${point()!.y}px`,
                width: `${point()!.width ?? 0}px`,
                height: `${point()!.height ?? 0}px`,
              }}
            />
          </Show>
          <div
            class={["otk-popover-panel", {
              "otk-popover-wide": props.size === "wide",
              "otk-popover-content": props.size === "content",
              "otk-popover-fit": props.size === "fit",
              "otk-popover-picker": props.size === "picker",
              "otk-popover-bounds-end": props.place === "bounds-end",
              "otk-popover-beside": props.place === "beside",
              "otk-popover-row": props.place === "row",
              "otk-popover-point": !!point() && !point()!.width &&
                !point()!.height,
              "otk-popover-tooltip": props.tooltipOnly,
            }]}
            id={anchor}
            data-help-placement={props.helpPlacement}
            data-popover-placement={props.place}
            popover={props.tooltipOnly ? "manual" : "auto"}
            role={props.tooltipOnly ? "tooltip" : props.panelRole}
            aria-label={props.tooltipOnly
              ? undefined
              : props.title ?? props.label}
            style={{ "position-anchor": props.anchorName ?? anchor }}
            ref={(el) => {
              panel = el;
            }}
            onBeforeToggle={(event) => {
              // Closing is non-cancellable and must not disappear into coalesced
              // toggle tasks. Opening/focus waits until the panel is actually shown.
              if (event.newState === "open") {
                releaseLayer = beforePopoverOpens(event, {
                  panel,
                  origin: request()?.origin ?? trigger,
                  kind: props.tooltipOnly || props.panelRole === "tooltip"
                    ? "passive"
                    : "interactive",
                  dismiss: () => dismiss(false),
                });
                return;
              }
              if (event.newState === "closed") {
                if (props.restoreOnLightDismiss && active && !restoringFocus) {
                  const invoker = trigger;
                  afterFocusLayout(() => {
                    if (!active && invoker.isConnected) {
                      if (ports.keyboard) {
                        ports.keyboard.focusOwner.surfaceClosed(invoker);
                      } else focusControl(invoker);
                    }
                  });
                }
                release();
                if (
                  !props.tooltipOnly && !restoringFocus &&
                  !props.restoreOnLightDismiss
                ) {
                  ports.keyboard?.focusOwner.surfaceClosed(undefined);
                }
              }
            }}
            onToggle={() => {
              // Reconcile native settlement without notifying consumers twice.
              setOpen(panel.matches(":popover-open"));
            }}
            onClick={(event) => {
              const button = (event.target as HTMLElement).closest("button");
              if (props.dismissOnAction && button && !button.disabled) {
                dismiss(undefined, event.detail ? "pointer" : "keyboard");
              }
            }}
          >
            <Surface
              ref={(element) => face = element}
              layout="popover"
              density={props.density}
              scroll={props.scroll ?? (props.tooltipOnly ? "none" : "surface")}
              title={props.title ? <h2>{props.title}</h2> : undefined}
              titleAction={props.titleAction}
              description={props.preview ? props.tooltip : undefined}
            >
              {props.children}
            </Surface>
          </div>
        </Portal>
      </Show>
    </span>
  );
}
