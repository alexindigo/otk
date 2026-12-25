// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import {
  createSignal,
  type Element as SolidElement,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { createPrimaryAction, requestRefusal } from "@otk/client";
import type {
  FormController,
  requestDisclosureIdentity,
  RequestResponse,
} from "@otk/client";
import PrimaryAction from "./PrimaryAction.tsx";
import { bindPrimaryAction } from "../state/primary-action.ts";
import type { FormAnswer, FormRequest } from "@otk/protocol";
import Takeover from "./surface/Takeover.tsx";
import Disclosure, { useDisclosure } from "./Disclosure.tsx";
import RequestDismiss from "./RequestDismiss.tsx";
import { bindDirtyInput } from "../state/dirty-input.ts";
import FeedbackStatus from "./FeedbackStatus.tsx";
import FormField from "./FormField.tsx";
import {
  ownedAction,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import type { TakeoverPorts } from "../registries/shell.ts";
import "./QuestionDock.css" with { type: "text" };
import "./FormDock.css" with { type: "text" };

export interface FormDockInputs {
  form: Readonly<
    Pick<
      FormController,
      | "state"
      | "derive"
      | "review"
      | "set"
      | "text"
      | "pick"
      | "customText"
      | "addCustom"
      | "reveal"
      | "setDeclineFeedback"
    >
  >;
  identity: ReturnType<typeof requestDisclosureIdentity>;
  response?: RequestResponse;
  connected?: boolean;
  onSettled(): void;
}

export default function FormDock(
  props: FormDockInputs & {
    request: FormRequest;
    entities?: import("@otk/client").EntityStateStore;
    connected?: boolean;
    notice?: () => SolidElement;
    focusNotice?(): void;
    childTitle?: string;
    where?: string;
    failureTarget?: import("@otk/protocol").FailureTarget;
    onReply(answer: FormAnswer): Promise<void>;
    onCancel(message?: string): Promise<void>;
    onDirty?(dirty: boolean, text?: string): void;
    onDismiss?(): void;
    opened?: TakeoverPorts["opened"];
  },
): SolidElement {
  const form = props.form;
  const identity = () => props.identity;
  const fold = useDisclosure("takeover", identity);
  const [attempted, attempt] = createSignal(false);
  const response = () => props.response;
  const pending = () => response()?.state === "sending";
  const feedbackPending = {
    kind: "pending",
    text: "Sending response...",
  } as const;
  const message = () => form.state.declineFeedback ?? "";
  let alive = true;
  let card!: HTMLElement;
  let trigger: HTMLButtonElement | undefined;
  const ports = useCommandPorts();
  const report = useOperationReporter();
  const derived = () => form.derive();
  bindDirtyInput(() => ({
    dirty: !!message() ||
      Object.values(form.state.drafts).some((draft) => draft.touched),
    text: [JSON.stringify(derived().answer), message()].filter(Boolean).join(
      "\n",
    ),
  }), (dirty, text) => props.onDirty?.(dirty, text));
  // Several form docks can mount at once (session and location forms), so the
  // close action is owner-scoped, not a singleton command.
  const close = ownedAction(
    "form.close",
    () => props.onDismiss ? props.onDismiss() : fold.set(false),
    { description: "Close form layer" },
  );
  onSettled(() => {
    props.opened?.(() => trigger);
    const release = ports.keyboard?.layer(
      close.commandId,
      () => card.contains(document.activeElement),
      20,
    );
    return () => {
      release?.();
      alive = false;
    };
  });
  onCleanup(() => {
    alive = false;
  });
  const send = async (cancel = false, feedback?: string) => {
    if (pending() || !alive || props.connected === false) return;
    attempt(true);
    if (!cancel && Object.keys(derived().issues).length) {
      form.review(false);
      return;
    }
    try {
      if (cancel) await props.onCancel(feedback);
      else await props.onReply(derived().answer);
      props.onSettled();
      if (alive) props.onDirty?.(false);
    } catch (cause) {
      if (response()?.state === "refused") return;
      report(cause, {
        actionLabel: "Sending form response",
        target: props.failureTarget,
      });
    }
  };
  const primary = createPrimaryAction({
    label: () => form.state.review ? "Send answers" : "Review answers",
    unavailable: () =>
      !alive
        ? "Form is no longer active"
        : props.connected === false
        ? "Reconnect to respond"
        : Object.values(derived().issues)[0],
    pending,
    pendingReason: "Sending response",
    run: () => {
      attempt(true);
      if (form.state.review) return send();
      form.review(true);
    },
  });
  const primaryState = bindPrimaryAction(primary);
  const answer = ownedAction("Answer form", () => primary.invoke(), {
    enabled: () => primaryState().available,
  });
  return (
    <section
      class="otk-form-dock"
      tabindex={-1}
      aria-label="Pending form"
      data-form={props.request.id}
      data-form-owner={props.request.owner.kind}
      ref={(element) => {
        card = element;
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void close();
        }
      }}
    >
      <Disclosure
        kind="formDecline"
        identity={identity()}
        variant="pill"
        label="Decline with feedback"
        hasContent={() => !pending()}
        layout={(decline) => (
          <Takeover
            request={props.request}
            notice={props.notice}
            responseFeedback={pending()
              ? feedbackPending
              : requestRefusal(response())}
            triggerRef={(button) => trigger = button}
            focusHome={props.focusNotice}
            fold={{ binding: fold, name: "form" }}
            peek={() => (
              <p class="otk-form-peek">
                {derived().active.length} fields need a response
              </p>
            )}
            heading={() => ({
              entities: props.entities,
              entityKey: props.request.owner.kind === "session"
                ? `session:${props.request.owner.sessionID}`
                : `project:${props.request.owner.directory}`,
              title: props.request.title,
              where: props.where ?? props.request.directory,
              childTitle: props.childTitle,
            })}
            actions={() => (
              <div class="otk-form-actions">
                <PrimaryAction
                  state={primaryState()}
                  tooltip={form.state.review
                    ? "Form answers - send the reviewed answers to the requester."
                    : "Form answers - review your entries before sending."}
                  class="otk-pill"
                  onInvoke={() => void answer()}
                />
                <Show when={!pending()}>
                  <Show when={form.state.review}>
                    <button
                      {...tooltip(
                        "Form answers - return to editing without sending them.",
                      )}
                      type="button"
                      class="otk-pill"
                      onClick={() => form.review(false)}
                    >
                      Edit answers
                    </button>
                  </Show>
                  {decline.trigger()}
                  <button
                    {...tooltip(
                      "Agent request - decline and cancel the requested execution without feedback.",
                    )}
                    type="button"
                    class="otk-pill"
                    onClick={() => void send(true)}
                  >
                    Cancel execution
                  </button>
                </Show>
                <RequestDismiss onDismiss={props.onDismiss} />
              </div>
            )}
          >
            <div class="otk-form-fields">
              <Show
                when={!form.state.review && !pending()}
                fallback={
                  <dl class="otk-form-review">
                    <For each={Object.entries(derived().answer)} keyed={false}>
                      {(entry) => (
                        <div>
                          <dt class="otk-control-label" title={entry()[0]}>
                            {props.request.fields.find((f) =>
                              f.key === entry()[0]
                            )?.title || entry()[0]}
                          </dt>
                          <dd>{JSON.stringify(entry()[1])}</dd>
                        </div>
                      )}
                    </For>
                  </dl>
                }
              >
                <For each={derived().visible} keyed={(f) => f.key}>
                  {(field) => (
                    <div
                      class="otk-form-field"
                      data-field={field().key}
                      data-kind={field().type}
                    >
                      <span
                        class="otk-control-label otk-form-label"
                        title={field().title || field().key}
                      >
                        {field().title || field().key}
                        {field().type !== "external" &&
                            (field() as { required?: boolean }).required
                          ? " (required)"
                          : ""}
                      </span>
                      <Show when={field().description}>
                        <p>{field().description}</p>
                      </Show>
                      <FormField
                        field={field()}
                        draft={form.state.drafts[field().key] ?? {}}
                        value={derived().answer[field().key]}
                        onValue={(value) => form.set(field().key, value)}
                        onText={(text) => form.text(field().key, text)}
                        onChoice={(value) => form.pick(field().key, value)}
                        onCustomText={(text) =>
                          form.customText(field().key, text)}
                        onAddCustom={() => form.addCustom(field().key)}
                      />
                      <Show
                        when={(attempted() ||
                          form.state.drafts[field().key]?.touched ||
                          (field() as { hidden?: boolean }).hidden) &&
                          derived().issues[field().key]}
                      >
                        <FeedbackStatus
                          validation={derived().issues[field().key]}
                        />
                      </Show>
                    </div>
                  )}
                </For>
                <For each={derived().hidden} keyed={(f) => f.key}>
                  {(field) => (
                    <div class="otk-form-hidden">
                      <span
                        class="otk-control-label"
                        title={field().title || field().key}
                      >
                        {field().title || field().key}:{" "}
                        {JSON.stringify(derived().answer[field().key])}
                      </span>
                      <button
                        {...tooltip(
                          `Suggested value - reveal the editor for ${
                            field().title || field().key
                          }.`,
                        )}
                        type="button"
                        class="otk-pill"
                        onClick={() => form.reveal(field().key)}
                      >
                        Override value
                      </button>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            {decline.region()}
          </Takeover>
        )}
      >
        {() => (
          <div class="otk-form-decline">
            <input
              aria-label="Feedback for the requester"
              value={message()}
              onInput={(e) => form.setDeclineFeedback(e.currentTarget.value)}
            />
            <Show when={message().trim()}>
              <button
                {...tooltip(
                  "Form decline - send your explanation and decline the request.",
                )}
                type="button"
                class="otk-pill"
                onClick={() => void send(true, message())}
              >
                Send feedback and decline
              </button>
            </Show>
          </div>
        )}
      </Disclosure>
    </section>
  );
}
