// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import {
  createPrimaryAction,
  type QuestionForm,
  type QuestionResponse,
  type requestDisclosureIdentity,
} from "@otk/client";
import {
  createEffect,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import type { QuestionRequest } from "@otk/protocol";
import PrimaryAction from "./PrimaryAction.tsx";
import { bindPrimaryAction } from "../state/primary-action.ts";
import "./QuestionDock.css" with { type: "text" };
import QuestionAnswers, { QuestionSpine } from "./QuestionAnswers.tsx";
import { FormChoices } from "./FormField.tsx";
import type { DockRegistry } from "../registries/renderers.ts";
import {
  BoundDisclosure,
  DisclosureButton,
  useDisclosure,
} from "./Disclosure.tsx";
import RequestDismiss, { NativeQuestionDismiss } from "./RequestDismiss.tsx";
import { bindDirtyInput } from "../state/dirty-input.ts";
import type { TakeoverPorts } from "../registries/shell.ts";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import NoticeFrame from "./NoticeFrame.tsx";
import ContentSlot from "./ContentSlot.tsx";
import PaneState from "./PaneState.tsx";
import DotRail from "./DotRail.tsx";
import OperationFeedback from "./OperationFeedback.tsx";
import ActionButton from "./ActionButton.tsx";
import { requestControl } from "./collapsed-request.ts";
import {
  createQuestionAccordion,
  initialOpenQuestions,
  nextUnansweredQuestion,
  questionAnswerSummary,
} from "./question-accordion.ts";

export function registerQuestionDock(docks: DockRegistry): void {
  docks.register({
    id: "questions",
    capability: "questions",
    render: (inputs) => inputs.questions,
  });
}

export interface QuestionDockInputs {
  form: Omit<QuestionForm, "subscribe" | "moveOwnAnswers">;
  identity: ReturnType<typeof requestDisclosureIdentity>;
  response?: QuestionResponse;
  connected?: boolean;
}

interface QuestionDockProps extends QuestionDockInputs {
  request: QuestionRequest;
  notice?: () => import("solid-js").Element;
  focusNotice?(): void;
  opened?: TakeoverPorts["opened"];
  childTitle?: string;
  where?: string;
  locationLight?: import("solid-js").Element;
  onReply(id: string, answers?: string[][]): Promise<void>;
  onDismiss?(): void;
  onDirty(value: boolean, input?: string): void;
}

function QuestionArrivalRail(props: { request: QuestionRequest }) {
  return (
    <DotRail
      class="otk-question-rule"
      variant="arrival"
      request={props.request}
    />
  );
}

/** View of one request; the form owns answers and the view owns disclosure. */
export default function QuestionDock(
  props: QuestionDockProps,
): import("solid-js").Element {
  const form = props.form;
  const count = form.questions.length;
  const grouped = count > 1;
  bindDirtyInput(() => ({
    dirty: form.state.drafts.some((draft) =>
      !!draft.own || draft.ownChosen || draft.picked.length > 0
    ),
    text: form.answers().map((item) => item.join(", ")).join("\n"),
  }), (dirty, text) => props.onDirty(dirty, text));
  const fold = useDisclosure("takeover", () => props.identity);
  const accordion = createQuestionAccordion(
    count,
    initialOpenQuestions(count, form.state.drafts),
  );
  const { openItems, current } = accordion;
  const nextUnanswered = () =>
    nextUnansweredQuestion(form.state.drafts, current());
  const response = () => props.response;
  const pending = () => response()?.state === "sending";
  const feedback = () => {
    const state = response();
    if (!state) return;
    return state.state === "failed"
      ? {
        ...state.feedback ?? { kind: "info" as const, text: "Answer kept" },
        action: state.canResend
          ? {
            label: "Retry response",
            description: "Question response - send these answers again.",
            run: () => void reply(state.answers?.map((item) => [...item])),
          }
          : state.feedback?.action,
      }
      : state.state === "sending"
      ? { kind: "pending" as const, text: "Sending answer..." }
      : undefined;
  };
  let card!: HTMLElement,
    advance!: HTMLButtonElement,
    disclosureTrigger: HTMLButtonElement | undefined,
    noticeControl: { focus(): void } | undefined,
    alive = true;
  const rowRefs: HTMLElement[][] = form.questions.map(() => []);
  const ownFields: HTMLTextAreaElement[] = [];
  const itemTitles: HTMLButtonElement[] = [];
  const panelID = createUniqueId();
  function submittedAnswers() {
    const submitted = response()?.answers;
    return form.questions.map((question, index) => ({
      topic: question.header,
      question: question.text,
      answer: submitted?.[index]?.join("\n") || "(not answered)",
    }));
  }
  createEffect(pending, (value, previous) => {
    if (previous === false && value && card.contains(document.activeElement)) {
      onSettled(() => noticeControl?.focus());
    }
  });
  const unavailable = () =>
    !alive
      ? "Question is no longer active"
      : props.connected === false
      ? "Reconnect to answer"
      : undefined;
  async function reply(answers?: string[][]) {
    if (pending() || unavailable()) return;
    await props.onReply(props.request.id, answers).catch(() => {
      // The request owns its failure. Never publish a mounted copy.
    });
  }
  const ports = useCommandPorts();
  const returnFocus = ports.keyboard?.focusOwner.returnLease(undefined, true);
  const reject = ownedCommand(ports, {
    id: "question.reject",
    title: "Dismiss question",
    category: "Attention",
    enabled: () => !pending() && !unavailable(),
    run: () => reply(undefined),
  });
  function dismissQuestion() {
    card.focus({ preventScroll: true });
    void reject();
  }
  const close = ownedCommand(ports, {
    id: "question.close",
    title: "Close question layer",
    category: "Attention",
    run: () => {
      if (
        document.activeElement instanceof HTMLTextAreaElement &&
        props.connected !== false
      ) {
        advance?.focus();
      } else if (props.onDismiss) props.onDismiss();
      else return fold.set(false);
    },
  });
  const primary = createPrimaryAction({
    label: () => grouped ? "Send answers" : "Send answer",
    unavailable: () =>
      unavailable() ??
        (nextUnanswered() === undefined
          ? undefined
          : "Choose an answer for each question"),
    pending,
    pendingReason: "Sending answer",
    run: () => reply(form.answers()),
  });
  const primaryState = bindPrimaryAction(primary);
  const answer = ownedCommand(ports, {
    id: "question.answer",
    title: "Answer question",
    category: "Attention",
    enabled: () => primaryState().available,
    run: () => primary.invoke(),
  });

  function rows() {
    return rowRefs[current()]?.filter((row) => row.isConnected) ?? [];
  }
  function focusRowElement(row: HTMLElement | undefined) {
    (row instanceof HTMLButtonElement ? row : ownFields[current()])?.focus();
  }
  function openItem(index: number, focusTitle = false) {
    if (!grouped || !form.questions[index]) return;
    accordion.open(index);
    onSettled(() => {
      if (focusTitle) itemTitles[index]?.focus();
      else focusRowElement(rows()[0]);
    });
  }
  function jumpToUnanswered() {
    const index = nextUnanswered();
    if (index !== undefined) openItem(index, true);
  }
  const toggleAllAction = requestControl(accordion.toggleAll);
  const nextUnansweredAction = requestControl(jumpToUnanswered);
  onSettled(() => {
    props.opened?.(() => disclosureTrigger);
    return ports.keyboard?.layer(
      "question.close",
      () => card.contains(document.activeElement),
      20,
    );
  });
  onCleanup(() => {
    returnFocus?.(undefined, card);
    alive = false;
  });

  function focusRow(delta: number) {
    const list = rows();
    if (!list.length) return;
    const at = list.findIndex((row) => row.contains(document.activeElement));
    const next = at === -1
      ? (delta > 0 ? 0 : list.length - 1)
      : (at + delta + list.length) % list.length;
    focusRowElement(list[next]);
  }
  function pickShortcut(option: number) {
    const index = current();
    const question = form.questions[index];
    if (!question || (grouped && !openItems().includes(index))) return false;
    if (option < question.options.length) form.pick(index, option);
    else if (option === question.options.length && question.custom) {
      form.chooseOwn(index);
    } else return false;
    return true;
  }
  function onKey(event: KeyboardEvent) {
    if (
      event.defaultPrevented || event.altKey || event.ctrlKey ||
      event.metaKey || event.isComposing
    ) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void close();
      return;
    }
    if (pending() || !fold.open() || event.target === disclosureTrigger) return;
    const key = event.key;
    if (event.target instanceof HTMLTextAreaElement) {
      if (key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        advance?.focus();
      }
      return;
    }
    if (key === "ArrowDown" || key === "j") focusRow(1);
    else if (key === "ArrowUp" || key === "k") focusRow(-1);
    else if (key === "ArrowLeft" || key === "h") openItem(current() - 1);
    else if (key === "ArrowRight" || key === "l") openItem(current() + 1);
    else if (/^[1-9]$/.test(key) && pickShortcut(Number(key) - 1)) {
      // The selected row is rendered from form state.
    } else if (key === "Enter" && event.target === card) void answer();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function questionPanel(index: number) {
    const question = form.questions[index];
    return (
      <>
        <p class="otk-question-text">{question.text}</p>
        <Show when={question.multiple}>
          <p class="otk-question-instructions">Choose any that apply.</p>
        </Show>
        <FormChoices
          options={question.options.map((option) => ({
            ...option,
            value: option.label,
          }))}
          selected={(value) => form.state.drafts[index].picked.includes(value)}
          onPick={(option) => form.pick(index, option)}
          custom={question.custom}
          multiple={question.multiple}
          own={form.state.drafts[index].own}
          ownChosen={form.isOwnChosen(index)}
          onOwn={() => form.chooseOwn(index)}
          onText={(text) => form.typeOwn(index, text)}
          row={(element, option) => rowRefs[index][option] = element}
          input={(element) => ownFields[index] = element}
        />
      </>
    );
  }
  const title = () =>
    grouped ? `${count} questions` : form.questions[0]?.header || "Question";
  return (
    <section
      class="otk-question-dock otk-question-path otk-turn-path-row is-last"
      role="region"
      tabindex="-1"
      aria-label="Pending question"
      ref={(element) => card = element}
      onKeyDown={onKey}
    >
      <QuestionSpine />
      <BoundDisclosure
        kind="takeover"
        binding={fold}
        variant="compact"
        class="otk-question-collapse"
        triggerRef={(element) => disclosureTrigger = element}
        regionLayout="flow"
        label="Respond to the question"
        accessibleLabel={fold.open()
          ? "Hide the question"
          : "Show the question"}
        hasContent={() => true}
        focusHome={props.focusNotice}
        layout={(slots) => (
          <div
            class="otk-question-body"
            ref={slots.frame}
            data-collapsed={slots.open() ? "false" : "true"}
          >
            <header class="otk-question-head">
              <h2 class="otk-question-topic">{title()}</h2>
              <QuestionArrivalRail request={props.request} />
              <div class="otk-question-place">
                {props.locationLight}
                <span>{props.where}</span>
                <Show when={props.childTitle}>
                  {(child) => <span>From {child()}</span>}
                </Show>
              </div>
              <Show when={grouped && slots.open() && !pending()}>
                <ActionButton
                  class="otk-pill otk-question-bulk"
                  action={toggleAllAction}
                >
                  {openItems().length === count ? "Collapse all" : "Expand all"}
                </ActionButton>
              </Show>
              {slots.trigger()}
            </header>
            {slots.region()}
          </div>
        )}
      >
        {() => (
          <>
            <Show
              when={!pending()}
              fallback={<QuestionAnswers items={submittedAnswers()} />}
            >
              <Show
                when={grouped}
                fallback={
                  <Show when={form.questions[0]}>
                    <div class="otk-question-single">{questionPanel(0)}</div>
                  </Show>
                }
              >
                <div class="otk-question-accordion">
                  <For each={form.questions}>
                    {(question, index) => {
                      const opened = () => openItems().includes(index());
                      const summary = () =>
                        questionAnswerSummary(form.state.drafts[index()]);
                      const id = () => `${panelID}-${index()}`;
                      return (
                        <div
                          class="otk-question-item"
                          onFocusIn={() => accordion.select(index())}
                        >
                          <DisclosureButton
                            class="otk-question-item-title"
                            controls={id()}
                            expanded={opened()}
                            ref={(element) => itemTitles[index()] = element}
                            onActivate={() => accordion.toggle(index())}
                          >
                            <span class="otk-question-item-summary">
                              <strong>
                                {question.header || `Question ${index() + 1}`}
                              </strong>
                              <ChevronDownIcon />
                              <Show when={!opened()}>
                                <span class="otk-question-preview">
                                  {question.text}
                                </span>
                                <Show
                                  when={summary()}
                                  fallback={
                                    <span class="otk-question-unanswered">
                                      Unanswered
                                    </span>
                                  }
                                >
                                  {(text) => (
                                    <span class="otk-question-answer-preview">
                                      {text()}
                                    </span>
                                  )}
                                </Show>
                              </Show>
                            </span>
                          </DisclosureButton>
                          <div
                            id={id()}
                            class="otk-question-item-body"
                            hidden={!opened()}
                          >
                            <Show when={opened()}>
                              {questionPanel(index())}
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Show>
            <PaneState placement="flow">
              <Show
                when={feedback()}
                fallback={<ContentSlot content={props.notice} />}
              >
                {(value) => (
                  <NoticeFrame embedded>
                    <OperationFeedback
                      feedback={value()}
                      control={(control) => noticeControl = control}
                    />
                  </NoticeFrame>
                )}
              </Show>
            </PaneState>
            <div class="otk-question-actions">
              <NativeQuestionDismiss
                hidden={pending()}
                disabled={!!unavailable()}
                onDismiss={dismissQuestion}
              />
              <RequestDismiss onDismiss={props.onDismiss} />
              <div class="otk-question-send">
                <Show
                  when={grouped && !pending() && nextUnanswered() !== undefined}
                >
                  <ActionButton
                    class="otk-pill"
                    action={nextUnansweredAction}
                  >
                    Next unanswered
                  </ActionButton>
                </Show>
                <PrimaryAction
                  state={primaryState()}
                  class="otk-pill otk-question-primary"
                  ref={(element) => advance = element}
                  onInvoke={() => void answer()}
                  tooltip="Question - send your answer to the agent."
                />
              </div>
            </div>
          </>
        )}
      </BoundDisclosure>
    </section>
  );
}
