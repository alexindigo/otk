// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import { MAX_SESSION_TITLE } from "@otk/protocol";
import type { ActionControl } from "@otk/client";
import ActionButton from "./ActionButton.tsx";
import { ChevronIcon, PeerDividerIcon } from "./ChromeIcons.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import StatusLight from "./StatusLight.tsx";
import TitleEditor, {
  ReservedLabel,
  type TitleFieldEvents,
  TitleLabel,
} from "./TitleEditor.tsx";
import {
  type CrumbItem,
  crumbPresentation,
  crumbRetryLabel,
  crumbTitle,
  showCompactCrumbTitle,
} from "./crumb-presentation.ts";
export type { CrumbItem } from "./crumb-presentation.ts";
const omission = " ... ";

export type CrumbActions = {
  onOpen(item: CrumbItem): ActionControl;
  onRename: TitleFieldEvents;
  onMenu(item: () => CrumbItem): ((control: HTMLElement) => void) | undefined;
  onFocus(
    item: () => CrumbItem,
    control: () => HTMLElement | undefined,
  ): ((frame: HTMLElement) => void) | undefined;
};

/** One crumb face, rendered as a link, an editor, or an inert sizing face. */
export default function Crumb(props: {
  item: CrumbItem;
  actions: CrumbActions;
  measure?: "full";
  compact?: boolean;
  menu?: boolean;
  feedbackID?: string;
  onShown?(): void;
}) {
  const face = () => crumbPresentation(props.item, props.menu, !!props.measure);
  const retryLabel = () => crumbRetryLabel(props.item, !!props.measure);
  const compactTitle = () => crumbTitle(face().title, !!props.measure);
  const native = nativeAttributes(() => ({
    ...face().attributes,
    ...face().place,
  }));
  const light = () => (
    <Show
      when={face().waitingLight}
      fallback={
        <StatusLight
          small
          state={face().light}
          running={face().running}
          dependencies={face().dependencies}
          label={retryLabel()}
        />
      }
    >
      {(state) => <ExecutionLed state={state()} />}
    </Show>
  );
  const isCompact = () =>
    showCompactCrumbTitle(props.item, !!props.compact, !!props.menu);
  const label = () => (
    <ReservedLabel
      reserve={!isCompact() && !props.menu ? face().title : undefined}
    >
      <span class="otk-trail-title otk-crumb-title otk-control-label">
        <Show
          when={isCompact()}
          fallback={
            <TitleLabel pending={props.item.pendingTitle}>
              {props.item.title}
            </TitleLabel>
          }
        >
          <span class="otk-trail-compact-title">
            <span class="otk-trail-first">
              {compactTitle().first}
            </span>
            <Show when={compactTitle().tail}>
              <span class="otk-trail-ellipsis">{omission}</span>
              <span class="otk-trail-tail">
                <span>{compactTitle().tail}</span>
              </span>
            </Show>
          </span>
        </Show>
      </span>
    </ReservedLabel>
  );
  let control: HTMLElement | undefined;
  const item = () => props.item;
  const menu = !props.measure && !props.menu
    ? props.actions.onMenu(item)
    : undefined;
  const focus = !props.measure && !props.menu
    ? props.actions.onFocus(item, () => control)
    : undefined;
  const bind = (el: HTMLElement) => {
    control = el;
    if (!face().waitingLight) menu?.(el);
  };
  return (
    <span
      class="otk-trail-link"
      ref={(frame) => focus?.(frame)}
    >
      <Show when={face().separator === "child"}>
        <span class="otk-trail-separator" aria-hidden="true">
          <ChevronIcon />
        </span>
      </Show>
      <Show when={face().separator === "peer"}>
        <span class="otk-trail-peer-divider" aria-hidden="true">
          <PeerDividerIcon />
        </span>
      </Show>
      <Show
        when={!props.measure}
        fallback={<span class={face().place.class}>{light()}{label()}</span>}
      >
        <Show
          keyed
          when={props.item.editing}
          fallback={
            <Show
              when={!face().waitingLight || !props.item.current}
              fallback={
                <span class={face().place.class}>{light()}{label()}</span>
              }
            >
              <ActionButton
                action={props.actions.onOpen(props.item)}
                href={props.menu ? undefined : props.item.href}
                ref={bind}
                location={face().place}
                attributes={face().attributes}
                label={face().title}
                statusDescription={[
                  props.item.tooltip ?? face().title,
                  retryLabel(),
                ].filter(
                  Boolean,
                ).join(". ")}
                onShown={props.onShown}
              >
                {light()}
                {label()}
              </ActionButton>
            </Show>
          }
        >
          {(field) => (
            <div
              {...native.attributes}
              ref={[bind, native.ref]}
              title={props.item.tooltip}
              aria-label={face().title}
            >
              {light()}
              <TitleEditor
                field={field}
                events={props.actions.onRename}
                label="Rename session"
                maxLength={MAX_SESSION_TITLE}
                feedbackID={props.feedbackID}
              />
            </div>
          )}
        </Show>
      </Show>
    </span>
  );
}
