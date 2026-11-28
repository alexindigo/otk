// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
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
import "./Tree.css" with { type: "text" };
import "./Disclosure.css" with { type: "text" };

// Solid treats an undefined default as no default, so a missing provider throws.
const DisclosuresContext = createContext<Disclosures | null>(null);
const DisclosureFocusContext = createContext<(() => boolean) | null>(null);
export const DisclosureFocusHome = createContext<(() => void) | null>(null);
/** Containers can supply placement for the native trigger. */
export const TreeTriggerContext = createContext<string | null>(null);

export function treeTriggerClass(): string | undefined {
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

function DisclosureIcon(props: { open?: boolean }): Element {
  return (
    <span class="otk-disclosure-icon" aria-hidden="true">
      <svg viewBox="0 0 9 9" fill="none">
        <rect x=".5" y=".5" width="8" height="8" />
        <path d="M2.5 4.5h4" />
        <Show when={!props.open}>
          <path d="M4.5 2.5v4" />
        </Show>
      </svg>
    </span>
  );
}

/** Browser-level rendering and keyboard policy, used by all disclosure presets. */
function DisclosureButton(props: {
  fold?: boolean;
  expanded: boolean;
  controls?: string;
  label?: string;
  hint?: string;
  class?: import("@solidjs/web").ComponentProps<"button">["class"];
  ref?(element: HTMLButtonElement): void;
  recordKind?: string;
  noReorder?: boolean;
  data?: { "data-rollup"?: string; "data-unseen-count"?: number | null };
  onActivate(event: MouseEvent): void;
  onArrow?(event: KeyboardEvent): void;
  children: Element;
}): Element {
  return (
    <button
      type="button"
      ref={(element) => props.ref?.(element)}
      class={[props.fold ? "otk-disclosure-button" : undefined, props.class]}
      aria-expanded={props.expanded ? "true" : "false"}
      aria-controls={props.controls}
      aria-label={props.label}
      data-record-kind={props.recordKind}
      data-no-reorder={props.noReorder ? "" : undefined}
      data-rollup={props.data?.["data-rollup"]}
      data-unseen-count={props.data?.["data-unseen-count"] ?? undefined}
      {...tooltip(props.hint)}
      onClick={(event) => props.onActivate(event)}
      onKeyDown={(event) => props.onArrow?.(event)}
    >
      {props.children}
    </button>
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
  variant: "label" | "meta" | "compact";
  tone?: "danger";
  label: string;
  accessibleLabel?: string;
  tooltip?: string;
  labelContent?: () => Element;
  lead?: () => Element;
  meta?: () => Element;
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
  const label = () => (
    <>
      <span
        class={["otk-disclosure-label", {
          "has-content": !!props.labelContent,
          "otk-control-label": !props.labelContent,
        }]}
        title={props.label}
      >
        {props.labelContent?.() ?? props.label}
      </span>
      {props.meta?.()}
    </>
  );
  const caption = (slot?: string) => (
    <Show when={slot} fallback={<>{props.lead?.()}{label()}</>}>
      <span class="otk-disclosure-lead">{props.lead?.()}</span>
      <span class="otk-disclosure-caption">{label()}</span>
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
  function Trigger() {
    const slot = treeTriggerClass();
    const inCompactTrack = () =>
      slot === "otk-tree-trigger" &&
      props.variant === "compact" && !!props.compactMeta;
    onCleanup(() => returnFocus(trigger));
    return (
      <DisclosureButton
        fold
        recordKind={props.recordKind}
        noReorder={!!slot}
        data={props.data}
        class={[props.class, slot, {
          "is-outgoing": !slot && props.outgoing,
          "is-track-aligned": props.trackAligned,
          "is-meta": props.variant === "meta",
          "is-compact": props.variant === "compact",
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
        <DisclosureIcon open={visible()} />
        <Show when={props.variant !== "compact"}>{caption(slot)}</Show>
        <Show when={inCompactTrack()} fallback={props.compactMeta?.()}>
          <span class="otk-disclosure-compact-meta">
            {props.compactMeta?.()}
          </span>
        </Show>
      </DisclosureButton>
    );
  }
  function Leaf() {
    const slot = treeTriggerClass();
    return (
      <span
        class={["otk-disclosure-leaf", props.class, slot, {
          "is-danger": props.tone === "danger",
        }]}
      >
        <span />
        {caption(slot)}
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
      class="otk-disclosure-region"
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
