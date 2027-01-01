// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createSignal,
  createUniqueId,
  type Element,
  Show,
} from "solid-js";
import { dynamic } from "@solidjs/web";
import type { ActionControl, ActionFeedback } from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import type { location, selection } from "./selection.ts";
import { commandHints, useCommandPorts } from "../keyboard/context.tsx";
import { tooltip } from "./tooltip.ts";
import ButtonFace from "./ButtonFace.tsx";
import type { ButtonAppearance } from "./button-appearance.ts";
import { unsettled, type UnsettledPaint } from "./Unsettled.tsx";
import {
  showActionButtonDescription,
  showActionButtonPendingStatus,
} from "./action-button-status.ts";

type ActionPresentation =
  | {
    menu?: never;
    /** Keep an unavailable action in the tab order so its reason can be read. */
    focusableUnavailable?: boolean;
    inline?: { popup?: "dialog" | "menu"; description?: string };
    href?: string;
    busy?: boolean;
    /** Keep unavailable controls focusable and show owner-managed status in help. */
    status?: "owner-tooltip";
  }
  | {
    /** Menu rows leave dismissal to the surface and status to their owner. */
    menu: { kind: "row" } | { kind: "command"; busy: boolean };
    focusableUnavailable?: never;
    inline?: never;
    href?: never;
    busy?: never;
    status?: never;
  };

/** Availability and execution are one input; callers cannot replace the handler. */
export default function ActionButton(
  props: ActionPresentation & {
    action: ActionControl;
    /** A composite hit target may choose among the same owner's actions. */
    hitAction?(event: MouseEvent | KeyboardEvent): ActionControl;
    class?: string;
    appearance?: ButtonAppearance;
    label?: string;
    title?: string;
    autofocus?: boolean;
    tabindex?: number;
    descriptionID?: string;
    tooltip?: string;
    statusDescription?: string;
    id?: string;
    ref?(element: HTMLElement): void;
    selection?: ReturnType<typeof selection>;
    location?: ReturnType<typeof location>;
    unsettled?: UnsettledPaint;
    "data-action"?: string;
    attributes?: {
      [attribute: `data-${string}`]: string | number | undefined;
    };
    pendingLabel?: string;
    unoffered?: Element;
    children: Element;
    onShown?(): void;
    /** Compact surfaces can place feedback in their existing feedback region. */
    onFeedback?(outcome: ActionFeedback): void;
  },
): Element {
  const hints = commandHints(useCommandPorts());
  const help = () =>
    [
      props.action.command
        ? hints.tooltip(props.action.command)
        : props.tooltip ?? props.inline?.description ?? props.title,
      props.statusDescription,
    ]
      .filter(Boolean).join(" ") || undefined;
  const [pending, setPending] = createSignal(false);
  const report = useOperationReporter();
  const [revision, setRevision] = createSignal(0);
  createEffect(() => props.action, (action) => {
    const update = () => setRevision((value) => value + 1);
    update();
    return action.subscribe(update);
  });
  const description = `action-${createUniqueId()}`;
  const availability = () => {
    revision();
    return props.action.availability();
  };
  const unavailable = () => {
    const value = availability();
    return value.available ? undefined : value;
  };
  const ownerStatus = () => props.status === "owner-tooltip";
  const actionHelp = () =>
    props.menu
      ? props.tooltip ?? help()
      : ownerStatus()
      ? [help(), unavailable()?.reason].filter(Boolean).join(" ")
      : help();
  const nativeButton = () => !props.inline && props.href === undefined;
  const unsettledPaint = () => unsettled(props.unsettled);
  const busy = () =>
    props.menu?.kind === "command"
      ? props.menu.busy
      : pending() || !!props.busy || !!props.unsettled;
  // Reject repeated activation without blurring the invoking control while
  // the action opens a panel or dialog that needs to remember focus.
  const unavailableOrBusy = () =>
    (!ownerStatus() && !!props.busy) || !availability().available;
  const disabled = () => pending() || unavailableOrBusy();
  const disablesNatively = () =>
    props.menu?.kind !== "command" && !ownerStatus() &&
    !props.focusableUnavailable && !props.inline && props.href === undefined;
  const status = () => ({
    menu: !!props.menu,
    ownerStatus: ownerStatus(),
    onFeedback: !!props.onFeedback,
    busy: busy(),
    pendingLabel: props.pendingLabel,
  });
  const described = () =>
    showActionButtonDescription({ ...status(), unavailable: !!unavailable() });
  const activate = (event: MouseEvent | KeyboardEvent) => {
    if (disabled()) {
      event.preventDefault();
      return;
    }
    if (props.href !== undefined) {
      if (
        !(event instanceof MouseEvent) || event.button !== 0 || event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      ) return;
      event.preventDefault();
    }
    if (props.inline && event.currentTarget instanceof HTMLElement) {
      event.currentTarget.focus({ preventScroll: true });
    }
    if (!props.menu) event.stopPropagation();
    const trackPending = !props.menu && !ownerStatus();
    if (trackPending) setPending(true);
    const action = props.hitAction?.(event);
    const result = action ? action.run() : props.action.run();
    void result.then((result) => {
      if (result.kind === "shown") props.onShown?.();
      else if ("feedback" in result) {
        if (props.onFeedback) props.onFeedback(result);
        else report(result.feedback);
      }
    }, report).finally(() => {
      if (trackPending) setPending(false);
    });
  };
  const native = nativeAttributes(() => ({
    ...props.attributes,
    "data-action": props["data-action"] ?? props.attributes?.["data-action"],
    ...props.selection,
    ...props.location,
    class: [
      props.location?.class ?? props.selection?.class ?? props.class,
      unsettledPaint()?.class,
    ].filter(Boolean).join(" ") || undefined,
    style: unsettledPaint()?.style,
    autofocus: props.autofocus || undefined,
    onClick: activate,
    onKeyDown: props.inline
      ? (event: KeyboardEvent) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) activate(event);
      }
      : undefined,
  }));
  // Text-flow actions need a non-atomic inline box; activation stays here.
  const Control = dynamic(() =>
    props.inline ? "span" : props.href === undefined ? ButtonFace : "a"
  );
  return (
    <Show
      when={!unavailable()?.hidden || busy()}
      fallback={props.unoffered}
    >
      <Control
        id={props.id}
        type={nativeButton() ? "button" : undefined}
        appearance={nativeButton() ? props.appearance : undefined}
        help={nativeButton() ? actionHelp() : undefined}
        href={props.href}
        role={props.menu?.kind === "command"
          ? "menuitem"
          : props.inline
          ? "button"
          : undefined}
        tabindex={props.tabindex ?? (props.inline ? 0 : undefined)}
        data-inline-action={props.inline ? "true" : undefined}
        aria-haspopup={props.inline?.popup}
        {...tooltip(nativeButton() ? undefined : actionHelp())}
        ref={(element: HTMLElement) => {
          native.ref(element);
          props.ref?.(element);
        }}
        {...native.attributes}
        aria-label={props.label}
        disabled={disablesNatively() ? unavailableOrBusy() : undefined}
        aria-disabled={!disablesNatively() || pending()
          ? disabled() ? "true" : ownerStatus() ? "false" : undefined
          : undefined}
        aria-busy={busy() ? "true" : props.menu ? undefined : "false"}
        aria-describedby={[
          props.descriptionID,
          described() ? description : undefined,
        ].filter(Boolean).join(" ") || undefined}
      >
        {props.children}
      </Control>
      <Show when={described()}>
        <span id={description}>
          <span hidden>{help()}</span>
          <Show when={!availability().available}>
            <ChromeMeta>{unavailable()?.reason}</ChromeMeta>
          </Show>
          <Show when={showActionButtonPendingStatus(status())}>
            <span role="status">{props.pendingLabel}</span>
          </Show>
        </span>
      </Show>
    </Show>
  );
}
