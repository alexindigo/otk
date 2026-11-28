// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createSignal,
  createUniqueId,
  type Element,
  Show,
} from "solid-js";
import { dynamic } from "@solidjs/web";
import type { ActionControl, ActionOutcome } from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import type { location, selection } from "./selection.ts";
import { commandHints, useCommandPorts } from "../keyboard/context.tsx";
import { tooltip } from "./tooltip.ts";

/** Availability and execution are one input; callers cannot replace the handler. */
export default function ActionButton(props: {
  action: ActionControl;
  /** A composite hit target may choose among the same owner's actions. */
  hitAction?(event: MouseEvent | KeyboardEvent): ActionControl;
  class?: string;
  label?: string;
  title?: string;
  autofocus?: boolean;
  /** A pointer activation may keep focus on the invoking input. */
  preservePointerFocus?(): boolean;
  tooltip?: string;
  id?: string;
  inline?: { popup?: "dialog" | "menu"; description?: string };
  expanded?: boolean;
  controls?: string;
  href?: string;
  ref?(element: HTMLElement): void;
  selection?: ReturnType<typeof selection>;
  location?: ReturnType<typeof location>;
  attributes?: {
    [attribute: `data-${string}`]: string | number | undefined;
  };
  pendingLabel?: string;
  busy?: boolean;
  unoffered?: Element;
  children: Element;
  onShown?(): void;
  /** Compact surfaces can place feedback in their existing feedback region. */
  onFeedback?(outcome: Exclude<ActionOutcome, { kind: "shown" }>): void;
}): Element {
  const hints = commandHints(useCommandPorts());
  const help = () =>
    props.action.command
      ? hints.tooltip(props.action.command)
      : props.tooltip ?? props.inline?.description ?? props.title;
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
  const busy = () => pending() || !!props.busy;
  // Reject repeated activation without blurring the invoking control while
  // the action opens a panel or dialog that needs to remember focus.
  const unavailableOrBusy = () => !!props.busy || !availability().available;
  const disabled = () => pending() || unavailableOrBusy();
  const described = () => !props.onFeedback && (!!unavailable() || busy());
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
    event.stopPropagation();
    setPending(true);
    const action = props.hitAction?.(event);
    const result = action ? action.run() : props.action.run();
    void result.then((result) => {
      if (result.kind === "shown") props.onShown?.();
      else if (props.onFeedback) props.onFeedback(result);
      else report(result.feedback);
    }, report).finally(() => setPending(false));
  };
  const native = nativeAttributes(() => ({
    ...props.attributes,
    ...props.selection,
    ...props.location,
    class: props.location?.class ?? props.selection?.class ?? props.class,
    autofocus: props.autofocus || undefined,
    onMouseDown: props.preservePointerFocus
      ? (event: MouseEvent) => {
        if (event.button === 0 && props.preservePointerFocus?.()) {
          event.preventDefault();
        }
      }
      : undefined,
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
    props.inline ? "span" : props.href === undefined ? "button" : "a"
  );
  return (
    <Show
      when={!unavailable()?.hidden || busy()}
      fallback={props.unoffered}
    >
      <Control
        id={props.id}
        type={!props.inline && props.href === undefined ? "button" : undefined}
        href={props.href}
        role={props.inline ? "button" : undefined}
        tabindex={props.inline ? 0 : undefined}
        data-inline-action={props.inline ? "true" : undefined}
        aria-haspopup={props.inline?.popup}
        {...tooltip(help())}
        ref={(element: HTMLElement) => {
          native.ref(element);
          props.ref?.(element);
        }}
        {...native.attributes}
        aria-label={props.label}
        aria-controls={props.controls}
        aria-expanded={props.expanded === undefined
          ? undefined
          : props.expanded
          ? "true"
          : "false"}
        disabled={!props.inline && props.href === undefined
          ? unavailableOrBusy()
          : undefined}
        aria-disabled={(props.inline || props.href !== undefined ||
            pending()) &&
            disabled()
          ? "true"
          : undefined}
        aria-busy={busy() ? "true" : "false"}
        aria-describedby={described() ? description : undefined}
      >
        {props.children}
      </Control>
      <Show when={described()}>
        <span id={description}>
          <span hidden>{help()}</span>
          <Show when={!availability().available}>
            <ChromeMeta>{unavailable()?.reason}</ChromeMeta>
          </Show>
          <Show when={busy()}>
            <span role="status">{props.pendingLabel ?? "Working..."}</span>
          </Show>
        </span>
      </Show>
    </Show>
  );
}
