// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import OperationFeedback from "./OperationFeedback.tsx";
import ComposerNotice from "./ComposerNotice.tsx";
import { createPrimaryAction } from "@otk/client";
import PrimaryAction from "./PrimaryAction.tsx";
import { bindPrimaryAction } from "../state/primary-action.ts";
import "./QuestionDock.css" with { type: "text" };
import Takeover from "./surface/Takeover.tsx";
import { TabPanels, TabStrip } from "./Tabs.tsx";
import QuestionAnswers from "./QuestionAnswers.tsx";
import { FormChoices } from "./FormField.tsx";
import type { DockRegistry } from "../registries/renderers.ts";
export function registerQuestionDock(docks: DockRegistry): void {
  docks.register({
    id: "questions",
    capability: "questions",
    render: (inputs) => inputs.questions,
  });
}
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { QuestionRequest } from "@otk/protocol";
import { createQuestionForm, requestDisclosureIdentity } from "@otk/client";
import { useDisclosure } from "./Disclosure.tsx";
import { solidState } from "../state/binding.ts";
import TakeoverHeader from "./TakeoverHeader.tsx";
import RequestDismiss from "./RequestDismiss.tsx";
import { bindDirtyInput } from "../state/dirty-input.ts";
import { useSessionPorts } from "../registries/session.tsx";
import type {
  SurfaceRegistry,
  TakeoverDefinition,
  TakeoverPorts,
} from "../registries/shell.ts";
export function registerQuestionTakeover(
  registry: SurfaceRegistry<TakeoverDefinition>,
): void {
  registry.register({
    id: "questions",
    capability: "questions",
    component: QuestionTakeover,
    active: (session) => session.questions().length > 0,
  });
}
function QuestionTakeover(
  props: TakeoverPorts = {},
) {
  const session = useSessionPorts(), { commands } = useCommandPorts();
  const request = () => session.questions()[0];
  return (
    <QuestionDock
      notice={props.notice}
      focusNotice={props.focusNotice}
      opened={props.opened}
      request={request()}
      where={request()
        ? session.location?.(request()!.sessionID) ??
          session.entry(request()!.sessionID)?.title
        : undefined}
      childTitle={request()?.sessionID !== session.sessionID()
        ? session.entry(request()?.sessionID ?? "")?.title
        : undefined}
      onDirty={(value, input) => session.dirty("questions", value, input)}
      onDismiss={session.requests && (() => {
        const current = request();
        if (!current) return;
        session.requests!.dismiss("question", current.id);
      })}
      onReply={(requestID, answers) =>
        commands.run("question.reply", {
          requestID,
          ...(answers ? { answers } : {}),
        })}
    />
  );
}
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
/**
 * View of one question request. All answer logic lives in `createQuestionForm`;
 * this renders its state and forwards intents. Focus stays at the UI edge.
 */
function Request(
  props: {
    request: QuestionRequest;
    notice?: () => import("solid-js").Element;
    focusNotice?(): void;
    opened?: TakeoverPorts["opened"];
    childTitle?: string;
    where?: string;
    onReply(id: string, answers?: string[][]): Promise<void>;
    onDismiss?(): void;
    onDirty(value: boolean, input?: string): void;
  },
) {
  const session = useSessionPorts();
  const form = createQuestionForm(props.request, solidState, session?.requests);
  bindDirtyInput(() => ({
    dirty: form.state.drafts.some((draft) =>
      !!draft.own || draft.ownChosen || draft.picked.length > 0
    ),
    text: form.answers().map((answer) => answer.join(", ")).join("\n"),
  }), (dirty, text) => props.onDirty(dirty, text));
  const fold = useDisclosure(
    "takeover",
    () =>
      requestDisclosureIdentity(
        session.requests?.server,
        "question",
        props.request,
      ),
  );
  const [responseRevision, setResponseRevision] = createSignal(0);
  onSettled(() => {
    const invalidate = () => setResponseRevision((value) => value + 1);
    const release = session.observeQuestionResponse?.(invalidate);
    invalidate();
    return release;
  });
  const response = () => {
    responseRevision();
    return session.questionResponse?.(props.request.id);
  };
  const pending = () => response()?.state === "sending";
  const feedback = () => {
    const state = response();
    if (!state) return;
    return state.state === "failed" && state.canResend
      ? {
        kind: "info" as const,
        text: "Answer kept",
        action: {
          label: "Retry response",
          description: "Question response - send these answers again.",
          run: () => void reply(state.answers?.map((answer) => [...answer])),
        },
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
  const step = () => form.state.step;
  const onReview = () => form.hasReview && step() === form.review;
  const answers = () =>
    form.questions.map((question, index) => ({
      question: question.header || question.text,
      answer:
        ((pending() ? response()?.answers : form.answers())?.[index]?.join(
          ", ",
        )) || "(not answered)",
    }));
  createEffect(
    () => pending(),
    (value, previous) => {
      if (previous === false && value) {
        onSettled(() => noticeControl?.focus());
      }
    },
  );
  const reply = async (answers?: string[][]) => {
    if (pending() || !primary.permitted()) return;
    await props.onReply(props.request.id, answers).catch(() => {
      // The request owns its failure. Never publish a mounted copy.
    });
  };
  const submit = () => primary.invoke("submit");
  const ports = useCommandPorts();
  const reject = ownedCommand(ports, {
    id: "question.reject",
    title: "Reject question",
    category: "Attention",
    enabled: () => !pending(),
    run: () => reply(undefined),
  });
  // Escape leaves the answer field, then dismisses locally without replying.
  const close = ownedCommand(ports, {
    id: "question.close",
    title: "Close question layer",
    category: "Attention",
    run: () => {
      if (
        document.activeElement instanceof HTMLTextAreaElement &&
        session?.connected?.() !== false
      ) {
        focusCurrent(true);
      } else if (props.onDismiss) props.onDismiss();
      else return reject();
    },
  });
  const primary = createPrimaryAction<"answer" | "submit">({
    label: () => {
      switch (form.primary()) {
        case "next":
          return "Next";
        case "review":
          return "Review";
        case "send":
          return form.hasReview ? "Send answers" : "Send answer";
      }
    },
    unavailable: () =>
      !alive
        ? "Question is no longer active"
        : session?.connected?.() === false
        ? "Reconnect to answer"
        : undefined,
    pending,
    pendingReason: "Sending answer",
    run: (intent) =>
      intent === "submit" || form.primary() === "send"
        ? reply(form.answers())
        : form.next(),
  });
  const primaryState = bindPrimaryAction(primary);
  const answer = ownedCommand(ports, {
    id: "question.answer",
    title: "Answer question",
    category: "Attention",
    enabled: () => primaryState().available,
    run: () => primary.invoke("answer"),
  });
  const goTo = (target: number) => {
    const wasClosed = !fold.open();
    form.goTo(target);
    void fold.set(true);
    if (wasClosed) onSettled(() => focusCurrent());
  };
  // Step navigation keeps its focus behavior; disclosure itself never enters a step.
  const rows = () => rowRefs[step()]?.filter((row) => row.isConnected) ?? [];
  const focus = (row: HTMLElement) =>
    (row instanceof HTMLButtonElement ? row : ownFields[step()])?.focus();
  const focusCurrent = (action = false) => {
    // Collapsing keeps native focus on the persistent header control. The
    // question owns every row reference; Tabs owns its own panel DOM.
    if (!fold.open()) return;
    focus(action || onReview() ? advance : rows()[0] ?? advance);
  };
  createEffect(step, (value, previous) => {
    if (previous !== undefined && value !== previous) focusCurrent();
  });
  onSettled(() => {
    props.opened?.(() => disclosureTrigger);
    const release = ports.keyboard?.layer(
      "question.close",
      () => card.contains(document.activeElement),
      20,
    );
    return () => {
      release?.();
      alive = false;
    };
  });
  // Keyboard: move DOM focus between the active panel's rows; keys map to intents.
  const focusRow = (delta: number) => {
    const list = rows();
    if (!list.length) return;
    const at = list.findIndex((row) => row.contains(document.activeElement));
    const next = list[(at + delta + list.length) % list.length];
    focus(next);
  };
  const onKey = (event: KeyboardEvent) => {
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
    if (pending() || event.target === disclosureTrigger) return;
    const typing = event.target instanceof HTMLTextAreaElement;
    const key = event.key;
    if (typing) {
      if (key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        focusCurrent(true);
      }
      return;
    }
    const q = form.questions[step()];
    const handled = (() => {
      if (["ArrowDown", "j"].includes(key)) focusRow(1);
      else if (["ArrowUp", "k"].includes(key)) focusRow(-1);
      else if (["ArrowLeft", "h"].includes(key)) goTo(step() - 1);
      else if (["ArrowRight", "l"].includes(key)) goTo(step() + 1);
      else if (q && /^[1-9]$/.test(key)) {
        const index = Number(key) - 1;
        if (index < q.options.length) form.pick(step(), index);
        else if (index === q.options.length && q.custom) form.chooseOwn(step());
        else return false;
      } else if (key === "Enter" && event.target === card) void answer();
      else return false;
      return true;
    })();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const questionPanel = (index: number) => {
    const q = form.questions[index];
    return (
      <FormChoices
        options={q.options.map((option) => ({
          ...option,
          value: option.label,
        }))}
        selected={(value) => form.state.drafts[index].picked.includes(value)}
        onPick={(option) => form.pick(index, option)}
        custom={q.custom}
        multiple={q.multiple}
        own={form.state.drafts[index].own}
        ownChosen={form.isOwnChosen(index)}
        onOwn={() => form.chooseOwn(index)}
        onText={(text) => form.typeOwn(index, text)}
        row={(element, option) => {
          rowRefs[index][option] = element;
        }}
        input={(element) => {
          ownFields[index] = element;
        }}
      />
    );
  };
  const tabs = [
    ...form.questions.map((q, index) => ({
      label: q.header || `Question ${index + 1}`,
      panel: () => questionPanel(index),
    })),
    { label: "Review", panel: () => <QuestionAnswers items={answers()} /> },
  ];
  const question = () => form.questions[step()];
  const topic = () => onReview() ? "Review" : question()?.header;
  const description = () =>
    onReview() ? "Check your answers" : question()?.text;
  return (
    <section
      class="otk-question-dock"
      tabindex="-1"
      aria-label="Pending question"
      ref={(el) => {
        card = el;
      }}
      onKeyDown={onKey}
    >
      <Takeover
        notice={feedback()
          ? () => (
            <ComposerNotice>
              <Show when={feedback()}>
                {(value) => (
                  <OperationFeedback
                    feedback={value()}
                    control={(control) => noticeControl = control}
                  />
                )}
              </Show>
            </ComposerNotice>
          )
          : props.notice}
        fold={{ binding: fold, name: "question" }}
        triggerRef={(element) => disclosureTrigger = element}
        focusHome={props.focusNotice}
        description={(open) => (
          <p
            class={["otk-question-text", { "otk-question-peek": !open() }]}
          >
            {description()}
            <Show when={open() && question()?.multiple}>
              {" "}
              <span class="otk-muted">Choose any.</span>
            </Show>
          </p>
        )}
        title={(trigger) => (
          <TakeoverHeader
            request={props.request}
            entityKey={`session:${props.request.sessionID}`}
            title="The agent asks"
            where={props.where}
            topic={
              <Show
                when={form.hasReview && !pending()}
                fallback={
                  <span
                    class="otk-question-topic otk-control-label"
                    title={topic()}
                  >
                    {topic()}
                  </span>
                }
              >
                <TabStrip
                  variant="steps"
                  compact
                  label="Questions"
                  tooltip={(tab) =>
                    tab.label === "Review"
                      ? "Answer review - show your answers before sending them."
                      : `Question ${tab.label} - show this question and its answer choices.`}
                  tabs={tabs}
                  selected={step()}
                  onSelect={goTo}
                />
              </Show>
            }
            childTitle={props.childTitle}
            trigger={trigger}
          />
        )}
        actions={() => (
          <div class="otk-question-actions">
            <button
              type="button"
              class="otk-pill"
              hidden={pending()}
              onClick={() => void reject()}
              {...tooltip("Question - skip it without answering.")}
            >
              Skip
            </button>
            <RequestDismiss onDismiss={props.onDismiss} />
            <div class="otk-question-send">
              <button
                type="button"
                class="otk-pill otk-question-submit"
                hidden={pending() || !form.hasReview ||
                  form.primary() === "send"}
                onClick={() => void submit()}
                {...tooltip(
                  "Question answers - send the answers given so far.",
                )}
              >
                Send answers so far
              </button>
              <PrimaryAction
                state={primaryState()}
                class="otk-primary otk-pill otk-question-primary"
                ref={(element) => {
                  advance = element;
                }}
                onInvoke={() => void answer()}
                tooltip={form.primary() === "send"
                  ? "Question - send your answer to the agent."
                  : "Question - continue to the next question or review your answers before sending."}
              />
            </div>
          </div>
        )}
      >
        <Show
          when={!pending()}
          fallback={<QuestionAnswers items={answers()} />}
        >
          <Show when={form.hasReview} fallback={questionPanel(0)}>
            <TabPanels borrowed tabs={tabs} selected={step()} />
          </Show>
        </Show>
      </Takeover>
    </section>
  );
}
export default function QuestionDock(
  props: {
    request?: QuestionRequest;
    notice?: () => import("solid-js").Element;
    focusNotice?(): void;
    opened?: TakeoverPorts["opened"];
    childTitle?: string;
    where?: string;
    onReply(id: string, answers?: string[][]): Promise<void>;
    onDismiss?(): void;
    onDirty(value: boolean, input?: string): void;
  },
): import("solid-js").Element {
  return (
    <For each={props.request ? [props.request] : []} keyed={(q) => q.id}>
      {(q) => (
        <Request
          notice={props.notice}
          focusNotice={props.focusNotice}
          opened={props.opened}
          request={q()}
          childTitle={props.childTitle}
          where={props.where}
          onReply={props.onReply}
          onDismiss={props.onDismiss}
          onDirty={props.onDirty}
        />
      )}
    </For>
  );
}
