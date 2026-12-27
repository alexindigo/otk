// SPDX-License-Identifier: LGPL-3.0-only
import "./TitleEditor.css" with { type: "text" };
import { createUniqueId, type Element, onSettled, Show } from "solid-js";
import type { InlineRenameField } from "@otk/client";
import FieldFeedback from "./FieldFeedback.tsx";
import { focusControl } from "../keyboard/focus.ts";

type TitleOwner = InlineRenameField<{ title: string; origin?: string }>;
export type TitleFieldData = TitleOwner["state"];
export type TitleFieldEvents = {
  onEdit(value: string): void;
  onCancel(): void;
  onCommit(value: string, trigger?: "blur"): void | Promise<void>;
};

/** The pending title is the submitted request, never a replacement index fact. */
export function TitleLabel(props: { pending?: string; children: Element }) {
  return (
    <span
      class={props.pending === undefined ? undefined : "otk-rename-pending"}
      aria-busy={props.pending !== undefined ? "true" : undefined}
    >
      {props.pending ?? props.children}
    </span>
  );
}

/** Reserve the heavier selected weight's width in one shared grid cell so
 * switching selection between regular and medium labels moves nothing. */
export function ReservedLabel(props: { reserve?: string; children: Element }) {
  return (
    <span class="otk-reserved-label" data-reserve={props.reserve}>
      {props.children}
    </span>
  );
}

/** Native input only. The injected owner owns editing, admission and failures. */
export function TitleFeedback(
  props: {
    owner: TitleOwner;
    id: string;
    /** Keep the whole reason in the sidebar edit frame; not disclosure intent. */
    expanded?: boolean;
  },
): Element {
  return (
    <FieldFeedback
      id={props.id}
      fullReason={props.expanded}
      validation={props.owner.state.invalid}
    />
  );
}
export default function TitleEditor(
  props:
    & ({ owner: TitleOwner } | {
      field: TitleFieldData;
      events: TitleFieldEvents;
    })
    & {
      label: string;
      maxLength?: number;
      feedbackID?: string;
      placeholder?: string;
      cancelOnBlur?: boolean;
    },
) {
  const state = () => "owner" in props ? props.owner.state : props.field;
  const title = () => state().input ?? state().editing!.title;
  const edit = (value: string) =>
    "owner" in props ? props.owner.edit(value) : props.events.onEdit(value);
  const cancel = () =>
    "owner" in props ? props.owner.cancel() : props.events.onCancel();
  const commit = (trigger?: "blur") =>
    "owner" in props
      ? props.owner.commit(title(), trigger)
      : props.events.onCommit(title(), trigger);
  const errorID = props.feedbackID ?? createUniqueId();
  let input!: HTMLInputElement;
  onSettled(() => {
    focusControl(input);
    input.select();
  });
  return (
    <span
      class="otk-title-editor"
      data-origin={state().editing?.origin}
      onClick={(event) => event.stopPropagation()}
      onDblClick={(event) => event.stopPropagation()}
    >
      <input
        ref={(element) => input = element}
        aria-label={props.label}
        title={props.label}
        placeholder={props.placeholder}
        readonly={state().pendingTitle !== undefined}
        aria-describedby={errorID}
        aria-invalid={state().invalid ? "true" : undefined}
        maxlength={props.maxLength}
        value={title()}
        onInput={(event) => edit(event.currentTarget.value)}
        onBlur={() => {
          const editing = state().editing;
          // Keyed moves can natively blur a connected editor. Let rendering and
          // its retained-focus owner settle before treating that as departure.
          onSettled(() =>
            queueMicrotask(() => {
              if (
                editing && input.isConnected &&
                document.activeElement !== input &&
                state().editing === editing
              ) {
                if (props.cancelOnBlur) {
                  if (state().pendingTitle === undefined) {
                    cancel();
                  }
                } else void commit("blur");
              }
            })
          );
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
          } else if (event.key === "Enter") {
            event.preventDefault();
            void commit();
          }
        }}
      />
      <Show when={!props.feedbackID}>
        <FieldFeedback
          id={errorID}
          validation={state().invalid}
        />
      </Show>
    </span>
  );
}
