// SPDX-License-Identifier: LGPL-3.0-only
import { type NativeHelpAttributes, tooltip } from "./tooltip.ts";
import { nativeAttributes } from "./native-attributes.ts";
import {
  DISCLOSURE_KINDS,
  type DisclosureContextInput,
  type DisclosureIdentity,
  type DisclosureKind,
  type Disclosures,
  type DisclosureState,
} from "@otk/client";
import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import { discloseInViewport } from "./viewport.ts";
import { afterFocusLayout, focusControl } from "../keyboard/focus.ts";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  CollapseIcon,
  ExpandIcon,
  PanelLeftIcon,
  PanelRightIcon,
  TerminalIcon,
} from "./ChromeIcons.tsx";
import { selection, toggle } from "./selection.ts";
import type { ComponentProps } from "@solidjs/web";
import "./Tree.css" with { type: "text" };
import "./Disclosure.css" with { type: "text" };

// Solid treats an undefined default as no default, so a missing provider throws.
const DisclosuresContext = createContext<Disclosures | null>(null);
const DisclosureFocusContext = createContext<(() => boolean) | null>(null);
export const DisclosureFocusHome = createContext<(() => void) | null>(null);
/** Containers can supply placement for the native trigger. */
export interface DisclosureTriggerSlots {
  readonly triggerClass: string;
  readonly glyphSlotClass: string;
  readonly leadSlotClass: string;
  readonly captionSlotClass: string;
  readonly compactGlyphSlotClass?: string;
  readonly compactMetaSlotClass?: string;
}
export const TreeTriggerContext = createContext<
  DisclosureTriggerSlots | null
>(null);

export function treeTriggerSlots(): DisclosureTriggerSlots | undefined {
  return useContext(TreeTriggerContext) ?? undefined;
}

/** The shared mount for shell and standalone disclosure owners. */
export function DisclosuresProvider(
  props: { owner: Disclosures; children: Element },
): Element {
  return (
    <DisclosuresContext value={props.owner}>
      {props.children}
    </DisclosuresContext>
  );
}

export function useDisclosures(): Disclosures | undefined {
  return useContext(DisclosuresContext) ?? undefined;
}

function useOwner(): Disclosures {
  const owner = useDisclosures();
  if (!owner) throw new Error("Disclosure requires a DisclosuresContext");
  return owner;
}

/** Read or forward intent without keeping a second copy of the open bit. */
export function useDisclosure(
  kind: DisclosureKind | Accessor<DisclosureKind>,
  identity: DisclosureIdentity | Accessor<DisclosureIdentity>,
  input?: DisclosureContextInput | Accessor<DisclosureContextInput | undefined>,
): DisclosureState {
  const owner = useOwner();
  const target = createMemo(() => ({
    kind: typeof kind === "function" ? kind() : kind,
    identity: typeof identity === "function" ? identity() : identity,
  }));
  const binding = createMemo(() =>
    owner.bind(
      target().kind,
      target().identity,
      typeof input === "function" ? input() : input,
    )
  );
  // Standalone transcript owners can use a non-reactive client state factory.
  const [revision, publish] = createSignal(0);
  createEffect(target, ({ kind, identity }) => {
    onCleanup(owner.subscribe(() => publish((n) => n + 1), kind, identity));
  });
  const current = () => {
    revision();
    return binding();
  };
  return {
    open: () => current().open(),
    chosen: () => current().chosen(),
    pending: () => current().pending(),
    error: () => current().error(),
    failureOrder: () => current().failureOrder(),
    set: (open) => binding().set(open),
    retry: () => binding().retry(),
  };
}

/** Subscribe once when a view derives membership over multiple identities. */
export function useDisclosureOwner() {
  const owner = useOwner();
  const [revision, publish] = createSignal(0);
  onCleanup(owner.subscribe(() => publish((n) => n + 1)));
  return () => {
    revision();
    return owner;
  };
}

function DisclosureIcon(
  props: {
    class?: string;
    open?: boolean;
    continuation?: boolean;
    chevron?: boolean;
    card?: () => Element;
  },
): Element {
  return (
    <span
      class={["otk-disclosure-icon", props.class, {
        "has-continuation": props.continuation,
        "is-box": !props.chevron && !props.card,
        "is-card-lead": !!props.card,
      }]}
      aria-hidden="true"
    >
      <Show
        when={props.card}
        fallback={
          <Show
            when={props.chevron}
            fallback={
              <svg viewBox="0 0 9 9" fill="none">
                <rect x=".5" y=".5" width="8" height="8" />
                <path d="M2.5 4.5h4" />
                <Show when={!props.open}>
                  <path d="M4.5 2.5v4" />
                </Show>
              </svg>
            }
          >
            <svg viewBox="0 0 9 9" fill="none">
              <path d={props.open ? "m1.5 6 3-3 3 3" : "m1.5 3 3 3 3-3"} />
            </svg>
          </Show>
        }
      >
        {props.card?.()}
      </Show>
    </span>
  );
}

export type DisclosureCause = "pointer" | "keyboard" | "arrow";
type PopupFace =
  & Pick<
    ComponentProps<"button">,
    "name" | "aria-invalid" | "aria-describedby" | "style" | "tabindex"
  >
  & {
    target: string;
    role?: "menuitem";
    applied: boolean;
    busy?: boolean;
    preview?: boolean;
    on?: boolean;
  };

/** Browser-level rendering and keyboard policy, used by all disclosure presets. */
export function DisclosureButton(props: {
  fold?: boolean;
  expanded: boolean;
  controls?: string;
  label?: string;
  hint?: string;
  disabled?: boolean;
  pending?: boolean;
  preservePointerFocus?(): boolean;
  class?: ComponentProps<"button">["class"];
  highlighted?: boolean;
  popup?: PopupFace;
  ref?(element: HTMLButtonElement): void;
  /** Native fact-help attributes only; this primitive still owns button semantics. */
  attributes?: NativeHelpAttributes;
  recordKind?: string;
  noReorder?: boolean;
  data?: { "data-rollup"?: string; "data-unseen-count"?: number | null };
  onActivate(event: MouseEvent): void;
  onArrow?(event: KeyboardEvent): void;
  children: Element;
}): Element {
  const helpNative = nativeAttributes(() => props.attributes ?? {});
  return (
    <button
      {...tooltip(props.hint, props.popup?.preview)}
      {...helpNative.attributes}
      type="button"
      ref={(element) => {
        helpNative.ref(element);
        props.ref?.(element);
      }}
      {...toggle({
        on: props.popup?.on,
        attributesOnly: true,
      })}
      class={[
        props.fold ? "otk-disclosure-button" : undefined,
        props.class,
        toggle({ on: props.highlighted }).class,
        props.popup?.on !== undefined
          ? toggle({ on: props.popup.on }).class
          : props.popup
          ? selection({
            kind: "candidate",
            selected: false,
            applied: props.popup.applied,
          }).class
          : undefined,
      ]}
      aria-expanded={props.expanded ? "true" : "false"}
      aria-controls={props.controls}
      aria-label={props.label}
      role={props.popup?.role}
      tabindex={props.popup?.tabindex}
      disabled={props.disabled}
      aria-disabled={props.pending ? "true" : undefined}
      aria-busy={props.popup || props.pending !== undefined
        ? (props.popup?.busy || props.pending ? "true" : "false")
        : undefined}
      aria-describedby={props.popup?.["aria-describedby"]}
      aria-invalid={props.popup?.["aria-invalid"]}
      popovertarget={props.popup?.target}
      name={props.popup?.name}
      style={props.popup?.style}
      data-record-kind={props.recordKind}
      data-no-reorder={props.noReorder ? "" : undefined}
      data-rollup={props.data?.["data-rollup"]}
      data-unseen-count={props.data?.["data-unseen-count"] ?? undefined}
      onMouseDown={(event) => {
        if (event.button === 0 && props.preservePointerFocus?.()) {
          event.preventDefault();
        }
      }}
      onClick={(event) => {
        if (props.disabled || props.pending) {
          event.preventDefault();
          return;
        }
        if (props.popup) event.preventDefault();
        props.onActivate(event);
      }}
      onKeyDown={(event) => props.onArrow?.(event)}
    >
      {props.children}
    </button>
  );
}

type SurfacePort<Target extends string | undefined = string> = {
  readonly expanded: boolean;
  readonly target: Target;
  setExpanded(next: boolean, cause: DisclosureCause): void;
};

type SurfaceDisclosureProps =
  & {
    label: string;
    hint?: string;
    class: string;
    ref?(element: HTMLButtonElement): void;
    attributes?: NativeHelpAttributes;
  }
  & (
    | {
      mode: "pane";
      face: "left" | "right" | "back";
      port: SurfacePort;
      disabled?: boolean;
    }
    | { mode: "terminal"; face: "hide" | "size"; port: SurfacePort }
    | {
      mode: "terminal";
      face: "visibility";
      port: SurfacePort<string | undefined> & {
        readonly disabled: boolean;
        readonly pending: boolean;
      };
      menu?: boolean;
      highlighted?: boolean;
      preservePointerFocus?(): boolean;
    }
    | {
      mode: "popup";
      face: Omit<PopupFace, "target">;
      port: SurfacePort;
      children: Element;
    }
  );

/** Surface presets share the trigger, but leave region lifetime and focus to their owner. */
export function SurfaceDisclosure(props: SurfaceDisclosureProps): Element {
  const disabled = () => {
    if (props.mode === "pane") return props.disabled;
    if (props.mode === "terminal" && props.face === "visibility") {
      return props.port.disabled;
    }
  };
  const glyph = () => {
    if (props.mode === "popup") return props.children;
    if (props.mode === "pane") {
      if (props.face === "left") return <PanelLeftIcon />;
      if (props.face === "right") return <PanelRightIcon />;
      return (
        <>
          <ArrowLeftIcon />
          <span class="otk-control-label">{props.label}</span>
        </>
      );
    }
    if (props.face === "hide") return <ChevronDownIcon />;
    if (props.face === "size") {
      return props.port.expanded ? <CollapseIcon /> : <ExpandIcon />;
    }
    return (
      <>
        <TerminalIcon />
        <Show when={props.face === "visibility" && props.menu}>
          <span class="otk-control-label">{props.label}</span>
        </Show>
      </>
    );
  };
  return (
    <DisclosureButton
      ref={props.ref}
      attributes={props.attributes}
      class={props.class}
      highlighted={props.mode === "terminal" && props.face === "visibility"
        ? props.highlighted
        : undefined}
      label={props.label}
      hint={props.hint ?? props.label}
      expanded={props.port.expanded}
      controls={props.port.target}
      disabled={disabled()}
      pending={props.mode === "terminal" && props.face === "visibility"
        ? props.port.pending
        : undefined}
      preservePointerFocus={props.mode === "terminal" &&
          props.face === "visibility" && !props.menu
        ? props.preservePointerFocus
        : undefined}
      popup={props.mode === "popup"
        ? { ...props.face, target: props.port.target }
        : undefined}
      onActivate={(event) => {
        if (props.mode === "terminal" && props.face === "visibility") {
          event.stopPropagation();
        }
        props.port.setExpanded(
          props.mode === "terminal" && props.face === "hide"
            ? false
            : !props.port.expanded,
          event.detail ? "pointer" : "keyboard",
        );
      }}
      onArrow={(event) => {
        if (
          disabled() || props.mode === "popup" ||
          props.mode === "terminal" &&
            (props.face === "hide" ||
              props.face === "visibility" &&
                (props.menu || props.port.pending))
        ) return;
        const next = arrowIntent(event, event.currentTarget ?? undefined);
        if (next !== undefined && next !== props.port.expanded) {
          props.port
            .setExpanded(next, "arrow");
        }
      }}
    >
      {glyph()}
    </DisclosureButton>
  );
}

function arrowIntent(event: KeyboardEvent, target: EventTarget | undefined) {
  if (
    !target || event.target !== target || document.activeElement !== target ||
    event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
    event.shiftKey || event.isComposing ||
    (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
  ) return undefined;
  event.preventDefault();
  event.stopPropagation();
  return event.key === "ArrowRight";
}

interface FoldProps {
  kind: DisclosureKind;
  variant: "label" | "meta" | "compact" | "pill" | "card";
  /** A preview's More/Less control extends already-visible content. */
  indicator?: "chevron";
  framed?: boolean;
  tone?: "danger";
  label: string;
  accessibleLabel?: string;
  tooltip?: string;
  labelContent?: () => Element;
  lead?: () => Element;
  meta?: () => Element;
  /** Omit the trailing chevron on card disclosures whose lead pin already toggles. */
  hideChevron?: boolean;
  /** Optional tucked decoration below a card's surface. */
  cardLayers?: () => Element;
  /** A noninteractive compact rollup remains beside, not over, the box. */
  compactMeta?: () => Element;
  hasContent: () => boolean;
  focusHome?: () => void;
  children?: (open: () => boolean) => Element;
  outgoing?: boolean;
  class?: string;
  recordKind?: string;
  /** A membership control can address its container's existing region. */
  controls?: string;
  /** A flat virtual hierarchy has no wrapper around its siblings. */
  flat?: boolean;
  regionId?: string;
  regionLabel?: string;
  regionLayout?: "flow";
  data?: { "data-rollup"?: string; "data-unseen-count"?: number | null };
  triggerRef?(element: HTMLButtonElement): void;
  /** Containers arrange these slots without borrowing disclosure behavior. */
  layout?: (slots: DisclosureSlots) => Element;
  /** The enclosing layout already owns the icon and caption tracks. */
  trackAligned?: boolean;
}

export type DisclosureProps = FoldProps & {
  identity: DisclosureIdentity;
  input?: DisclosureContextInput;
};

interface DisclosureSlots {
  trigger(): Element;
  region(): Element;
  open(): boolean;
  frame(element: HTMLElement): void;
  /** Only a branch's own title can forward Left/Right; activation is its own. */
  titleKeys(event: KeyboardEvent): void;
}

/** One state binding, keyboard contract and region lifetime for every fold. */
export default function Disclosure(props: DisclosureProps): Element {
  const state = useDisclosure(
    () => props.kind,
    () => props.identity,
    () => props.input,
  );
  return <BoundDisclosure {...props} binding={state} />;
}

/** A topology projection can lend its existing registry binding to the fold. */
export function BoundDisclosure(
  props: FoldProps & {
    binding: DisclosureState | undefined;
  },
): Element {
  const visible = () => props.hasContent() && (props.binding?.open() ?? false);
  const ancestor = useContext(DisclosureFocusContext);
  const focusHome = useContext(DisclosureFocusHome);
  const id = createUniqueId();
  let frame: HTMLElement | undefined;
  let region: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const focus = (): boolean => {
    return focusControl(trigger, { preventScroll: true }) ||
      (ancestor?.() ?? false);
  };
  const returnFocus = (origin: HTMLElement | undefined) => {
    if (!origin?.contains(document.activeElement)) return;
    afterFocusLayout(() => {
      if (
        document.activeElement !== document.body ||
        document.querySelector(
          "dialog:modal, :popover-open:not(.otk-popover-tooltip)",
        )
      ) return;
      if (!focus()) (props.focusHome ?? focusHome)?.();
    });
  };
  onCleanup(() => returnFocus(frame));
  const label = (includeMeta = true) => (
    <>
      <span
        class={["otk-disclosure-label", {
          "has-content": !!props.labelContent,
          "otk-control-label": !props.labelContent,
        }]}
        title={props.variant === "card" ? undefined : props.label}
      >
        {props.labelContent?.() ?? props.label}
      </span>
      {includeMeta ? props.meta?.() : undefined}
    </>
  );
  const caption = (slots?: DisclosureTriggerSlots) => (
    <Show when={slots} fallback={<>{props.lead?.()}{label()}</>}>
      <span class={["otk-disclosure-lead", slots?.leadSlotClass]}>
        {props.lead?.()}
      </span>
      <span class={["otk-disclosure-caption", slots?.captionSlotClass]}>
        {label()}
      </span>
    </Show>
  );
  const change = (value: boolean, event: MouseEvent | KeyboardEvent) => {
    if (value === visible()) return;
    if (!value && region?.contains(document.activeElement)) focus();
    discloseInViewport(
      frame ?? trigger,
      value,
      (next) => void props.binding?.set(next),
      event.isTrusted,
      trigger,
    );
  };
  const handleArrow = (event: KeyboardEvent, target?: EventTarget | null) => {
    if (!props.hasContent()) return;
    const next = arrowIntent(event, target ?? undefined);
    if (next !== undefined) change(next, event);
  };
  function Body() {
    onCleanup(() => {
      if (region?.contains(document.activeElement)) focus();
    });
    return props.children?.(visible);
  }
  function CardFace() {
    return (
      <>
        <DisclosureIcon card={() => props.lead?.()} />
        <span
          class={["otk-fold-card-surface", {
            "is-stacked": !!props.cardLayers,
            "is-open": visible(),
            "no-chevron": !!props.hideChevron,
          }]}
        >
          {label(false)}
          <Show when={props.meta}>
            <span class="otk-fold-card-detail">{props.meta?.()}</span>
          </Show>
          <Show when={!props.hideChevron}>
            <span class="otk-fold-card-chevron" aria-hidden="true">
              <ChevronDownIcon />
            </span>
          </Show>
        </span>
        <Show when={props.cardLayers}>
          <span
            class={["otk-fold-card-stack", { "is-open": visible() }]}
            aria-hidden="true"
          >
            {props.cardLayers?.()}
          </span>
        </Show>
      </>
    );
  }
  function Trigger() {
    const slots = treeTriggerSlots();
    const inCompactTrack = () =>
      !!slots?.compactMetaSlotClass &&
      props.variant === "compact" && !!props.compactMeta;
    onCleanup(() => returnFocus(trigger));
    return (
      <DisclosureButton
        fold
        recordKind={props.recordKind}
        noReorder={!!slots}
        data={props.data}
        class={[props.class, slots?.triggerClass, {
          "is-outgoing": !slots && props.outgoing,
          "is-track-aligned": props.trackAligned,
          "is-meta": props.variant === "meta",
          "is-framed": props.framed,
          "is-compact": props.variant === "compact",
          "is-pill": props.variant === "pill",
          "is-card": props.variant === "card",
          "has-card-stack": props.variant === "card" && !!props.cardLayers,
          "has-compact-meta": inCompactTrack(),
          "is-danger": props.tone === "danger",
        }]}
        ref={(el) => {
          trigger = el;
          props.triggerRef?.(el);
        }}
        expanded={visible()}
        controls={props.flat
          ? undefined
          : props.controls ?? props.regionId ?? id}
        label={props.accessibleLabel ??
          (props.variant === "compact" ? props.label : undefined)}
        hint={props.tooltip ??
          `${props.label} - ${visible() ? "hide" : "show"} the details.`}
        onActivate={(event) => change(!visible(), event)}
        onArrow={(event) => handleArrow(event, trigger)}
      >
        <Show
          when={props.variant === "card"}
          fallback={
            <>
              <DisclosureIcon
                class={inCompactTrack()
                  ? slots?.compactGlyphSlotClass
                  : slots?.glyphSlotClass}
                open={visible()}
                chevron={props.indicator === "chevron"}
                continuation={!slots && (props.kind === "activity" ||
                  props.kind === "silent" || props.kind === "recordKinds" ||
                  props.kind === "failureDetails")}
              />
              <Show when={props.variant !== "compact"}>{caption(slots)}</Show>
              <Show when={inCompactTrack()} fallback={props.compactMeta?.()}>
                <span
                  class={[
                    "otk-disclosure-compact-meta",
                    slots?.compactMetaSlotClass,
                  ]}
                >
                  {props.compactMeta?.()}
                </span>
              </Show>
            </>
          }
        >
          <CardFace />
        </Show>
      </DisclosureButton>
    );
  }
  function Leaf() {
    const slots = treeTriggerSlots();
    return (
      <span
        class={["otk-disclosure-leaf", props.class, slots?.triggerClass, {
          "is-danger": props.tone === "danger",
        }]}
      >
        <span class={slots?.glyphSlotClass} />
        {caption(slots)}
      </span>
    );
  }
  const triggerSlot = () => (
    <Show
      when={props.hasContent()}
      fallback={
        <Show
          when={props.variant !== "compact" &&
            DISCLOSURE_KINDS[props.kind].empty === "leaf"}
        >
          <Leaf />
        </Show>
      }
    >
      <Trigger />
    </Show>
  );
  const regionSlot = () => (
    <div
      class={["otk-disclosure-region", {
        "is-flow": props.regionLayout === "flow",
      }]}
      id={props.regionId ?? id}
      role="group"
      aria-label={props.regionLabel}
      hidden={!visible()}
      ref={(el) => region = el}
    >
      <DisclosureFocusContext value={focus}>
        <Show when={visible()}>
          <Body />
        </Show>
      </DisclosureFocusContext>
    </div>
  );
  const frameSlot = (element: HTMLElement) => frame = element;
  if (props.layout) {
    return props.layout({
      trigger: triggerSlot,
      region: regionSlot,
      open: visible,
      frame: frameSlot,
      titleKeys: (event) => handleArrow(event, event.currentTarget),
    });
  }
  if (props.controls || props.flat) return triggerSlot();
  return (
    <Show
      when={props.hasContent() || DISCLOSURE_KINDS[props.kind].empty === "leaf"}
    >
      <div class="otk-disclosure-frame" ref={frameSlot}>
        {triggerSlot()}
        {regionSlot()}
      </div>
    </Show>
  );
}
