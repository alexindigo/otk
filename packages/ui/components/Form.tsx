// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { createFailurePresenter, createFormIntent } from "@otk/client";
import "./Form.css" with { type: "text" };
import {
  createContext,
  createSignal,
  createUniqueId,
  type Element,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import type { ComponentProps } from "@solidjs/web";
import { nativeAttributes } from "./native-attributes.ts";
import { ownedAction, useOperationReporter } from "../keyboard/context.tsx";
import { afterFocusChange } from "../keyboard/focus.ts";
import FieldFeedback from "./FieldFeedback.tsx";
import ActionSlot from "./ActionSlot.tsx";
import ButtonFace from "./ButtonFace.tsx";
import Select, { type SelectProps } from "./Select.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import { pendingFormFieldValue } from "./form-submission.ts";

export interface FormControl {
  /** Read one captured text entry while this form's local submit is pending. */
  readonly pendingFieldValue: (name: string) => string | undefined;
}

const FormContext = createContext<
  | {
    pending(): boolean;
    invalid(): { name: string; text?: string } | undefined;
    feedbackID: string;
  }
  | null
>(null);
export default function Form(
  props: {
    title: string;
    spacious?: boolean;
    submitLabel: string;
    tooltip?: string;
    cancelTooltip?: string;
    pendingLabel?: string;
    /** Borrow an operation whose lifetime is longer than this mounted form. */
    pending?: boolean;
    /** Read-only probes capture a value but do not lock the user's next edit. */
    editableWhilePending?: boolean;
    feedback?: import("@otk/client").Feedback | null;
    /** The submitted operation publishes its own rejection. */
    submitFailure?: "feature-owned";
    submitDisabled?: boolean;
    submitAlign?: "start" | "end";
    onCancel?(): Promise<void>;
    control?(control: FormControl): void;
    children: Element;
    onSubmit(form: FormData): Promise<void>;
  },
): Element {
  const intent = createFormIntent<FormData, void>({
    capture(value) {
      const captured = new FormData();
      for (const [name, item] of value) captured.append(name, item);
      return captured;
    },
    presenter: createFailurePresenter(),
    diagnostic: (id, cause) => console.error("Form diagnostic", id, cause),
  });
  const report = useOperationReporter();
  const [invalid, setInvalid] = createSignal<{ name: string; text?: string }>();
  const [revision, setRevision] = createSignal(0);
  onCleanup(intent.subscribe(() => setRevision(revision() + 1)));
  const state = () => {
    revision();
    return intent.state;
  };
  props.control?.({
    pendingFieldValue: (name) => pendingFormFieldValue(state(), name),
  });
  const pending = () => props.pending ?? state().pending;
  const context = {
    pending: () => pending() && !props.editableWhilePending,
    invalid,
    feedbackID: createUniqueId(),
  };
  let status: { focus(): void } | undefined, button!: HTMLButtonElement;
  let editRevision = 0;
  const send = ownedAction(
    "form.submit",
    (data: FormData) => props.onSubmit(data),
    { arguments: { type: "local" } },
  );
  const cancel = ownedAction("form.cancel", () => props.onCancel?.(), {
    enabled: () => pending() && !!props.onCancel,
  });
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (pending() || props.submitDisabled) return;
    const form = event.currentTarget as HTMLFormElement;
    for (const field of form.elements) {
      if (
        !(field instanceof HTMLInputElement ||
          field instanceof HTMLTextAreaElement ||
          field instanceof HTMLSelectElement) ||
        !field.willValidate || field.validity.valid
      ) continue;
      const reason = field.validity.valueMissing
        ? "Fill in this field."
        : field.validity.typeMismatch && field instanceof HTMLInputElement &&
            field.type === "url"
        ? "Enter a complete URL, including http:// or https://."
        : field.validationMessage;
      setInvalid({ name: field.name, text: reason });
      field.focus();
      return;
    }
    setInvalid(undefined);
    const submittedRevision = editRevision;
    const data = new FormData(form);
    const focus = event.submitter === document.activeElement;
    try {
      const work = intent.submit(data, send);
      if (focus) afterFocusChange(document, () => status?.focus());
      await work;
    } catch (cause) {
      // Retain the rejected field's accessibility state without a second
      // copy of the operation error. An edit releases that association.
      const feedback = state().feedback;
      if (
        submittedRevision === editRevision && feedback?.kind === "error" &&
        feedback.field
      ) {
        setInvalid({ name: feedback.field });
      }
      if (props.submitFailure !== "feature-owned") {
        report(cause, { actionLabel: props.submitLabel });
      }
    }
  };
  return (
    <FormContext value={context}>
      <form
        class={["otk-form", {
          "is-pending": pending(),
          "is-spacious": props.spacious,
        }]}
        onSubmit={submit}
        novalidate
        onInput={() => {
          editRevision++;
          setInvalid(undefined);
        }}
        aria-busy={pending() ? "true" : undefined}
      >
        <fieldset aria-label={props.title}>
          {props.children}
        </fieldset>
        <ActionSlot
          class="otk-form-action"
          align={props.submitAlign === "start" ? undefined : "end"}
          pending={pending()}
          pendingLabel={props.pendingLabel ?? "Working..."}
          control={(control) => status = control}
          focusAction={() => {
            if (button.isConnected) button.focus();
          }}
        >
          <ButtonFace
            appearance="primary"
            ref={(element) => button = element}
            type="submit"
            disabled={props.submitDisabled}
            help={props.tooltip ?? `${props.submitLabel} - submit this form.`}
          >
            {props.submitLabel}
          </ButtonFace>
        </ActionSlot>
        <Show when={pending() && props.onCancel}>
          <button
            type="button"
            {...tooltip(
              props.cancelTooltip ??
                "Form submission - cancel the current attempt.",
            )}
            onClick={() =>
              void cancel().catch((cause) =>
                report(cause, { actionLabel: "Cancelling operation" })
              )}
          >
            Cancel
          </button>
        </Show>
      </form>
    </FormContext>
  );
}
/** Native fields borrow the form's captured lifetime without parent DOM mutation. */
function formField(
  name: () => unknown,
  described: () => unknown,
) {
  const form = useContext(FormContext),
    id = createUniqueId();
  const invalid = () => {
    const current = form?.invalid();
    return current && current.name === name() ? current : undefined;
  };
  const validation = () => invalid()?.text;
  return {
    form,
    id,
    validation,
    get description() {
      const description = described();
      return [typeof description === "string" ? description : undefined, id]
        .filter(Boolean).join(" ");
    },
    get invalid(): "true" | undefined {
      return invalid() ? "true" : undefined;
    },
  };
}
export function FormInput(props: ComponentProps<"input">): Element {
  const field = formField(() => props.name, () => props["aria-describedby"]);
  const native = nativeAttributes(() => props);
  return (
    <>
      <input
        {...native.attributes}
        ref={[props.ref, native.ref]}
        readonly={field.form?.pending() || props.readonly}
        aria-describedby={field.description}
        aria-invalid={field.invalid}
      />
      <Show when={field.validation()}>
        <FieldFeedback id={field.id} validation={field.validation()} />
      </Show>
    </>
  );
}
export function FormTextarea(props: ComponentProps<"textarea">): Element {
  const field = formField(() => props.name, () => props["aria-describedby"]),
    native = nativeAttributes(() => props);
  return (
    <>
      <ScrollRegion
        as="textarea"
        {...native.attributes}
        ref={[props.ref, native.ref]}
        class={["otk-form-textarea", props.class]}
        readonly={field.form?.pending() || props.readonly}
        aria-describedby={field.description}
        aria-invalid={field.invalid}
      />
      <Show when={field.validation()}>
        <FieldFeedback id={field.id} validation={field.validation()} />
      </Show>
    </>
  );
}
export function FormSelect(
  props: SelectProps & { pending?: boolean },
): Element {
  const field = formField(() => props.name, () => props["aria-describedby"]);
  return (
    <>
      <Select
        {...props}
        readonly={field.form?.pending() || props.pending || props.readonly}
        aria-describedby={field.description}
        aria-invalid={field.invalid}
      />
      <Show when={field.validation()}>
        <FieldFeedback id={field.id} validation={field.validation()} />
      </Show>
    </>
  );
}
export function Credentials(
  props: { required: boolean; newPassword?: boolean },
): Element {
  return (
    <>
      <label>
        Username<FormInput
          name="username"
          autocomplete="username"
          required={props.required}
        />
      </label>
      <label>
        Password<FormInput
          name="password"
          type="password"
          autocomplete={props.newPassword ? "new-password" : "current-password"}
          required={props.required}
        />
      </label>
    </>
  );
}
