// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { For, Show } from "solid-js";
import type { FormDraft } from "@otk/client";
import type { FormField as Field, FormValue } from "@otk/protocol";
import { ChoiceFrame } from "./ChoiceFrame.tsx";
import ContentTextarea from "./ContentTextarea.tsx";
import Checkbox from "./Checkbox.tsx";
import { CloseIcon } from "./ChromeIcons.tsx";
import "./FormField.css" with { type: "text" };
/** The same native toggle as preference controls, with explicit unanswered state. */
function FormToggle(
  props: { label: string; value?: boolean; onChange(value: boolean): void },
) {
  return (
    <label class="otk-form-toggle">
      <Checkbox
        role="switch"
        tooltip={`${props.label} - ${
          props.value === true ? "turn this answer off" : "turn this answer on"
        }.`}
        aria-label={props.label}
        checked={props.value === true}
        onChange={(e) => props.onChange(e.currentTarget.checked)}
      />
      <span>
        {props.value === undefined
          ? "Not answered"
          : props.value
          ? "On"
          : "Off"}
      </span>
    </label>
  );
}
/** One choice renderer for legacy questions and typed form values. */
export function FormChoice(props: {
  label: string;
  description?: string;
  selected: boolean;
  multiple?: boolean;
  onPick(): void;
  onRemove?(): void;
  row?(element: HTMLElement): void;
}) {
  return (
    <ChoiceFrame
      label={props.label}
      description={props.description}
      selected={props.selected}
      multiple={props.multiple}
      onPick={props.onPick}
      row={props.row}
      accessory={props.onRemove
        ? () => (
          <button
            {...tooltip(
              `Answer ${props.label} - remove this choice from your answers.`,
            )}
            type="button"
            class="otk-icon-button"
            aria-label={`Remove ${props.label}`}
            onClick={() => props.onRemove?.()}
          >
            <CloseIcon />
          </button>
        )
        : undefined}
    />
  );
}
/** One choice renderer for legacy questions and typed form fields. */
export function FormChoices(props: {
  options: readonly { value: string; label: string; description?: string }[];
  selected(value: string): boolean;
  onPick(index: number): void;
  multiple?: boolean;
  custom?: boolean;
  own: string;
  ownChosen?: boolean;
  onOwn(): void;
  onText(text: string): void;
  row?(element: HTMLElement, index: number): void;
  input?(element: HTMLTextAreaElement): void;
}) {
  let input: HTMLTextAreaElement | undefined;
  return (
    <div class="otk-question-options">
      <For each={props.options} keyed={false}>
        {(option, index) => (
          <FormChoice
            label={option().label}
            description={option().description}
            selected={props.selected(option().value)}
            multiple={props.multiple}
            row={(el) => props.row?.(el, index)}
            onPick={() => props.onPick(index)}
          />
        )}
      </For>
      <Show when={props.custom}>
        <ChoiceFrame
          label="Type your own answer"
          selected={!!props.ownChosen}
          multiple={props.multiple}
          row={(el) => props.row?.(el, props.options.length)}
          onPick={(event) => {
            if (event.target !== input) {
              props.onOwn();
              input?.focus();
            }
          }}
          editor={() => (
            <ContentTextarea
              ref={(el) => {
                input = el;
                props.input?.(el);
              }}
              class="otk-choice-editor"
              aria-label="Custom answer"
              name="question-answer"
              rows={1}
              placeholder="Type your own answer"
              value={props.own}
              onInput={(event) => props.onText(event.currentTarget.value)}
            />
          )}
        />
      </Show>
    </div>
  );
}
export default function FormField(
  props: {
    field: Field;
    draft: FormDraft;
    value?: FormValue;
    onValue(value?: FormValue): void;
    onText(text: string): void;
    onChoice(value: string): void;
    onCustomText(text: string): void;
    onAddCustom(): void;
  },
) {
  const field = () => props.field;
  const custom = () => props.draft.custom ?? "";
  const values = () => Array.isArray(props.value) ? props.value : [];
  const stringField = () =>
    field().type === "string"
      ? field() as Extract<Field, { type: "string" }>
      : undefined;
  const choices = () =>
    field().type === "multiselect"
      ? (field() as Extract<Field, { type: "multiselect" }>).options
      : stringField()?.options;
  const choose = (index: number) => {
    const options = choices(), value = options?.[index]?.value;
    if (value === undefined) return;
    props.onChoice(value);
  };
  const external = () =>
    field().type === "external"
      ? field() as Extract<Field, { type: "external" }>
      : undefined;
  const safeUrl = () => {
    const url = external()?.url;
    try {
      const parsed = new URL(url ?? "");
      return ["https:", "http:"].includes(parsed.protocol)
        ? parsed.href
        : undefined;
    } catch {
      return;
    }
  };
  return (
    <div class="otk-form-control">
      <Show when={choices()}>
        {(options) => (
          <>
            <FormChoices
              options={options()}
              multiple={field().type === "multiselect"}
              selected={(value) =>
                field().type === "multiselect"
                  ? values().includes(value)
                  : props.value === value}
              onPick={choose}
              custom={!!stringField()?.custom}
              own={props.draft.customValue ??
                (typeof props.value === "string" &&
                    !choices()?.some((x) => x.value === props.value)
                  ? props.value
                  : "")}
              ownChosen={typeof props.value === "string" &&
                !choices()?.some((x) => x.value === props.value)}
              onOwn={() => props.onText(props.draft.customValue ?? "")}
              onText={props.onText}
            />
            <Show
              when={field().type === "multiselect" &&
                (field() as Extract<Field, { type: "multiselect" }>).custom}
            >
              <div class="otk-form-custom">
                <input
                  aria-label="Custom value"
                  placeholder="Add a value"
                  value={custom()}
                  onInput={(e) => props.onCustomText(e.currentTarget.value)}
                />
                <Show when={custom().length}>
                  <button
                    {...tooltip(
                      "Custom value - add the entered value to this answer.",
                    )}
                    type="button"
                    class="otk-pill"
                    onClick={() => props.onAddCustom()}
                  >
                    Add value
                  </button>
                </Show>
              </div>
              <For
                each={values().filter((v) =>
                  !choices()?.some((o) => o.value === v)
                )}
                keyed={false}
              >
                {(value) => (
                  <FormChoice
                    label={value()}
                    selected
                    multiple
                    onPick={() => props.onChoice(value())}
                    onRemove={() => props.onChoice(value())}
                  />
                )}
              </For>
            </Show>
          </>
        )}
      </Show>
      <Show when={field().type === "string" && !choices()}>
        <input
          aria-label={field().title || field().key}
          type={stringField()?.format === "email"
            ? "email"
            : stringField()?.format === "uri"
            ? "url"
            : "text"}
          placeholder={stringField()?.placeholder ??
            (stringField()?.format === "date-time"
              ? "2026-11-09T12:30:00-08:00"
              : stringField()?.format === "date"
              ? "YYYY-MM-DD"
              : undefined)}
          value={typeof props.value === "string" ? props.value : ""}
          onInput={(e) => props.onText(e.currentTarget.value)}
        />
      </Show>
      <Show when={field().type === "number" || field().type === "integer"}>
        <input
          type="text"
          inputmode={field().type === "integer" ? "numeric" : "decimal"}
          aria-label={field().title || field().key}
          value={props.draft.text ??
            (typeof props.value === "number" ? String(props.value) : "")}
          onInput={(e) => props.onText(e.currentTarget.value)}
        />
      </Show>
      <Show when={field().type === "boolean"}>
        <div class="otk-form-boolean">
          <FormToggle
            label={field().title || field().key}
            value={typeof props.value === "boolean" ? props.value : undefined}
            onChange={props.onValue}
          />
          <Show
            when={props.value !== undefined &&
              !(field() as { required?: boolean }).required}
          >
            <button
              {...tooltip("Optional answer - leave this field unanswered.")}
              type="button"
              class="otk-pill"
              onClick={() => props.onValue(undefined)}
            >
              Clear answer
            </button>
          </Show>
        </div>
      </Show>
      <Show when={external()}>
        <div class="otk-form-external">
          <Show
            when={safeUrl()}
            fallback={<p>This external address cannot be opened safely.</p>}
          >
            {(url) => (
              <a
                class="otk-pill"
                href={url()}
                {...tooltip(
                  "External step - open the requested page in a new tab.",
                )}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open external step
              </a>
            )}
          </Show>
          <FormToggle
            label="I completed this step"
            value={props.value === true}
            onChange={(value) => props.onValue(value ? true : undefined)}
          />
        </div>
      </Show>
    </div>
  );
}
