// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActionControl,
  collectionState,
  emptyPaneState,
  errorFeedback,
  type FailureValue,
  type Feedback,
  messageOutcomeAt,
  messagePresentation,
  messageTimeValue,
  type Selection,
  sessionResult,
  type TranscriptOwner,
} from "@otk/client";
import { createMemo, type Element, Show } from "solid-js";
import { useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import { useUiRegistries } from "../registries/context.tsx";
import type { IndexEntry, PermissionRequest, Preferences } from "@otk/protocol";
import type { WorkRead } from "../features/work-ports.ts";
import {
  ContentIdentityProvider,
  replySourceIncomplete,
  TranscriptRecords,
} from "../features/transcript-context.tsx";
import { replyCopyTarget } from "../features/content-target.ts";
import { bindReplyCopy } from "../features/reply-copy.ts";
import { contextTarget } from "./context-target.ts";
import { ChevronIcon } from "./ChromeIcons.tsx";
import ActionButton from "./ActionButton.tsx";
import ChromeMeta, { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import Clock from "./Clock.tsx";
import { DisclosureFocusHome } from "./Disclosure.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import PaneState from "./PaneState.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import TimeValue from "./TimeValue.tsx";
import WorkRunList from "./WorkRunList.tsx";
import type { WorkRuns } from "./work-log.ts";
import { sessionOpenControl } from "./session-open.ts";
import "./WorkPanelView.css" with { type: "text" };

type Report = NonNullable<Parameters<typeof ActionButton>[0]["onFeedback"]>;

function WorkTurnHeader(props: {
  title: string;
  work: WorkRuns;
  time: ReturnType<typeof messageTimeValue>;
  at?: number;
  previous: ActionControl;
  next: ActionControl;
  reply: ActionControl;
  replyRef(element: HTMLElement): void;
  onFeedback: Report;
}): Element {
  const step = (action: ActionControl, left: boolean, label: string) => (
    <ActionButton
      action={action}
      class="otk-icon-button otk-work-step"
      title={label}
      label={label}
      onFeedback={props.onFeedback}
    >
      <ControlIcon>
        <ChevronIcon left={left} />
      </ControlIcon>
    </ActionButton>
  );
  return (
    <header class="otk-work-turn">
      {step(props.previous, true, "Previous reply")}
      <ActionButton
        action={props.reply}
        ref={props.replyRef}
        class="otk-work-turn-identity"
        label="Show reply"
        title="Show reply"
        onFeedback={props.onFeedback}
      >
        <span class="otk-work-turn-title otk-control-label" title={props.title}>
          {props.title}
        </span>
        <MetaRow whole>
          <MetaItem rank={1} required>
            <ChromeMeta>
              {props.work.actionText}
              <Show when={props.work.failedText}>
                <span class="otk-work-failed">
                  {props.work.failedText}
                </span>
              </Show>
            </ChromeMeta>
          </MetaItem>
          <MetaItem rank={2}>
            <ChromeMeta>
              <TimeValue value={props.time} />
            </ChromeMeta>
          </MetaItem>
          <Show when={props.at !== undefined}>
            <MetaItem rank={3}>
              <Clock at={props.at!} />
            </MetaItem>
          </Show>
        </MetaRow>
      </ActionButton>
      {step(props.next, false, "Next reply")}
    </header>
  );
}

export default function WorkPanelView(props: {
  session?: Selection;
  prefs: Preferences;
  records?: Pick<
    TranscriptOwner,
    | "state"
    | "interaction"
    | "nativeSource"
    | "projection"
    | "prepareSource"
    | "residentSource"
  >;
  read?: Pick<WorkRead, "shown" | "reply" | "runs" | "title" | "mountKey">;
  entry?: IndexEntry;
  answered: boolean;
  exhausted: boolean;
  error?: Feedback | FailureValue;
  permissions: PermissionRequest[];
  reportFailure?(cause: unknown): void;
}): Element {
  const { parts } = useUiRegistries();
  const { commands } = useCommandPorts();
  const session = () => props.session;
  const prefs = () => props.prefs;
  const records = () => props.records;
  const read = () => props.read;
  const shown = () => read()?.shown;
  const reply = () => read()?.reply;
  const work = () => read()?.runs;
  const entry = () => props.entry;
  const display = createMemo(() => {
    const message = reply()?.message;
    return message &&
      messagePresentation(message, sessionResult(entry(), message));
  });
  const run = (id: string, args?: unknown) =>
    void commands.run(id, args).catch((cause) => props.reportFailure?.(cause));
  const target = () => ({ ...session(), label: entry()?.title });
  const child = (sessionID: string) =>
    sessionOpenControl(commands, sessionID, entry()?.title ?? "", undefined, {
      unshown: "The child session was not opened.",
      recovery: "Try opening the session again.",
    });
  const step = (delta: -1 | 1, label: string): ActionControl => {
    const destination = delta < 0 ? shown()?.previous : shown()?.next;
    const action = commands.control("work.step", { delta }, {
      target: target(),
      active: () =>
        destination !== undefined &&
        destination === (delta < 0 ? shown()?.previous : shown()?.next),
      unshown: "No reply was shown.",
      recovery: "Try selecting the reply again.",
    });
    return destination ? action : {
      ...action,
      availability: () => ({ available: false, reason: label }),
    };
  };
  const onFeedback: Report = (outcome) =>
    props.reportFailure?.(outcome.feedback);
  const state = () =>
    collectionState(
      props.answered,
      Number(!!(reply() && work() && records())),
    );
  const readError = () => {
    const raw = props.error ?? props.records?.state.error ??
      props.records?.state.pageError;
    if (!raw) return undefined;
    return typeof raw === "object" && "kind" in raw && "text" in raw
      ? raw as Feedback
      : errorFeedback(raw as FailureValue);
  };
  const paneState = () => emptyPaneState(state(), !!readError());
  const identity = () => ({
    ...session(),
    ownerID: reply()?.key,
    messageID: reply()?.message.id,
    directory: entry()?.directory,
  });
  const copy = createMemo(() => {
    const value = reply(), owner = records();
    if (!value || !owner) return;
    const projectText = (part: import("@otk/protocol").Part) =>
      parts.presentation(part, prefs()).text;
    const text = createMemo(() =>
      owner.residentSource?.(value.message.id, projectText)
    );
    const binding = bindReplyCopy(
      text,
      () => owner.prepareSource?.(value.message.id, projectText),
    );
    return {
      prepare: binding.prepare,
      target: () =>
        replyCopyTarget(
          identity(),
          replySourceIncomplete(owner, value, props.exhausted) ||
            !!work()?.copyable(),
          binding,
        ),
    };
  });
  const prepareCopy = () => copy()?.prepare();
  const replyTarget = contextTarget(() => {
    prepareCopy();
    return { kind: "reply", data: copy()?.target() };
  });
  let workHome: HTMLElement | undefined;
  const focusHome = () => focusControl(workHome, { preventScroll: true });
  return (
    <div
      class="otk-work-panel"
      ref={contextTarget(() => ({
        kind: "session",
        area: true,
        data: session() && entry() &&
          {
            ...session(),
            title: entry()!.title,
            directory: entry()!.directory,
          },
      }))}
    >
      <Show
        when={reply() && work() && records()}
        fallback={
          <PaneState>
            <Show
              when={session()}
              fallback="Choose a session to view its Work log."
            >
              <Show
                when={paneState() === "failed" && readError()}
                fallback={
                  <Show
                    when={paneState() === "empty"}
                    fallback={<ProgressStatus text="Loading Work log..." />}
                  >
                    No work in this session yet.
                  </Show>
                }
              >
                {(failure) => (
                  <PaneState class="otk-muted" feedback={failure()} />
                )}
              </Show>
            </Show>
          </PaneState>
        }
      >
        {(owner) => (
          <div
            class="otk-work-panel-reply"
            ref={replyTarget}
            onPointerEnter={prepareCopy}
            onFocusIn={prepareCopy}
          >
            <WorkTurnHeader
              title={read()!.title}
              work={work()!}
              time={messageTimeValue(display()?.time)}
              at={messageOutcomeAt(display()?.time)}
              previous={step(-1, "Previous reply")}
              next={step(1, "Next reply")}
              reply={commands.control("work.reply", undefined, {
                target: target(),
                shown: () => true,
                unshown: "The conversation did not reveal the reply.",
                recovery: "Try showing the reply again.",
              })}
              onFeedback={onFeedback}
              replyRef={(element) => workHome = element}
            />
            <Show when={read()?.mountKey} keyed>
              {(_key) => (
                <TranscriptRecords
                  interaction={owner().interaction}
                  placement="workPanel"
                  nativeSource={owner().nativeSource}
                >
                  <ContentIdentityProvider
                    value={identity()}
                  >
                    <DisclosureFocusHome value={focusHome}>
                      <WorkRunList
                        work={work()!}
                        reply={reply()!}
                        selected={shown()?.run}
                        prefs={prefs()}
                        directory={entry()?.directory}
                        permissions={props.permissions}
                        streaming={!!display()?.streaming}
                        onOpenChild={(id) => run("session.child", id)}
                        childAction={child}
                        onFeedback={onFeedback}
                      />
                    </DisclosureFocusHome>
                  </ContentIdentityProvider>
                </TranscriptRecords>
              )}
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
