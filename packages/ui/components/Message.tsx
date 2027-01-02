// SPDX-License-Identifier: LGPL-3.0-only
import { isAssistantTerminal } from "@otk/protocol";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { scopedEntityFacts } from "../entity-facts.ts";
import "./Message.css" with { type: "text" };
import {
  formatAssistantModelLabel,
  isReplyTurnSettled,
  isUncommittedPromptView,
  messageOutcomeAt,
  messageTimeValue,
  partitionProgressiveTurnSteps,
  selectExecutionStoppingFailures,
  shouldCompactTurnSteps,
  shouldShowEmptyProsePlaceholder,
  shouldShowReplyRow,
  summarizeReplyCollapseFacts,
  workFailureFeedback,
} from "@otk/client";
import FeedbackStatus from "./FeedbackStatus.tsx";
import ReplyRunStatus from "./ReplyRunStatus.tsx";
import { createMemo, type Element, For, onSettled, Show } from "solid-js";
import {
  type MessagePresentation,
  messagePresentation,
  type ReplyAgentSource,
  replyAgentSummary,
} from "@otk/client";
import WorkStrip from "./WorkStrip.tsx";
import { InlineWorkFailureGroup } from "./WorkFailureGroup.tsx";
import ActionButton from "./ActionButton.tsx";
import EntityPill from "./EntityPill.tsx";
import ChromeMeta, { MetaItem } from "./ChromeMeta.tsx";
import { metaTextString, metaTextToken } from "./meta-text.ts";
import TimeValue from "./TimeValue.tsx";
import { ContentWindow, type VirtualListControl } from "./VirtualList.tsx";
import ResponseProgress from "./ResponseProgress.tsx";
import TurnUsage from "./TurnUsage.tsx";
import UsageTokenCount from "./UsageTokenCount.tsx";
import type { TurnUsage as Usage } from "@otk/client";
import type { UsageSummary } from "@otk/protocol";
import {
  createMessageLayout,
  messageLayoutRole,
  messagePartPresentation,
  partGroupHasNext,
} from "./message-layout.ts";
import type { WorkRuns } from "./work-log.ts";
import MessageFooter, { type FooterCompletion } from "./MessageFooter.tsx";
import { contextTarget } from "./context-target.ts";
import type {
  Message as OtkMessage,
  Part,
  PermissionRequest,
  QuestionCall,
} from "@otk/protocol";
import { useUiRegistries } from "../registries/context.tsx";
import type { Preferences } from "@otk/protocol";
import PartsView from "./PartsView.tsx";
import {
  ContentIdentityProvider,
  contentOwner,
  sourceRegion,
  useToolDetail,
} from "../features/transcript-context.tsx";
import { replyCopyTarget, reportAction } from "../features/content-target.ts";
import { bindReplyCopy } from "../features/reply-copy.ts";
import { promptView as historyPromptView } from "@otk/client";
import PromptBubble from "./PromptBubble.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { usePathSemantics } from "./PathProvider.tsx";
import TurnPath, {
  TurnPathChipStop,
  TurnPathEmpty,
  TurnPathRecordList,
  TurnPathRow,
  TurnPathSkillStop,
} from "./TurnPath.tsx";
import { TurnPathStepFold } from "./TurnPathFold.tsx";
import {
  firstLeadingTurnPathSegment,
  preReplyTurnPathStops,
} from "./turn-path-collapse.ts";
import { QuestionCallRecord } from "./QuestionAnswers.tsx";
import { settledQuestionCalls } from "./question-answers.ts";
import {
  hasVisibleRunStatus,
  projectReplyTurnPath,
  replyEndBeadClick,
  replySpineTopology,
  turnPathErrorStop,
  type TurnPathSkill,
  type TurnPathStop,
} from "./turn-path.ts";
export interface MessageControl {
  reveal(): void;
  revealFooter(): Promise<void>;
}
function ReplyStart(props: {
  source: ReplyAgentSource & {
    timing?: import("@otk/protocol").TurnTiming;
    outcomeTime?: import("@otk/protocol").OutcomeTime;
  };
  sessionID: string;
}) {
  const session = useOptionalSessionPorts();
  return (
    <span
      class="otk-reply-start"
      data-reply-source={props.source.messageID}
    >
      <EntityPill
        label={props.source.agent}
        facts={scopedEntityFacts(session, {
          sessionID: props.sessionID,
          turnID: props.source.turnID ?? props.source.messageID,
          timing: props.source.timing,
          outcomeTime: props.source.outcomeTime,
          model: props.source.model,
        })}
      />
    </span>
  );
}
export function MessageBodyFrame(props: {
  transcript?: boolean;
  user?: boolean;
  uncommitted?: boolean;
  created?: boolean;
  focusable?: boolean;
  ref?(element: HTMLDivElement): void;
  children: Element;
}): Element {
  return (
    <div
      class={[
        props.transcript
          ? "otk-transcript-frame"
          : props.user
          ? "otk-user-bubble"
          : "otk-message-content",
        {
          "otk-created-trigger": props.created,
          "is-uncommitted": props.user && !props.transcript &&
            props.uncommitted,
          "otk-surface-glimmer": props.user && !props.transcript &&
            !!props.uncommitted,
        },
      ]}
      ref={(element) => props.ref?.(element)}
      tabindex={props.focusable ? "0" : undefined}
      data-otk-focus={props.focusable ? "content" : undefined}
      data-uncommitted={props.user && !props.transcript && props.uncommitted
        ? "true"
        : undefined}
    >
      {props.children}
    </div>
  );
}

export default function Message(
  props: {
    sidecarId?: string;
    sessionTitle?: string;
    ownerID?: string;
    message: OtkMessage;
    articleLabel?: string;
    answerLabel?: string;
    questionCalls?: readonly QuestionCall[];
    turnTiming?: import("@otk/protocol").TurnTiming;
    sourceTime?(messageID: string): number | undefined;
    sourceOutcomeTime?(
      messageID: string,
    ): import("@otk/protocol").OutcomeTime | undefined;
    segments?: import("@otk/client").TranscriptReply["segments"];
    runStatus?: import("@otk/protocol").RunStatus;
    openRunWork?(): void;
    lastID?: string;
    /** True for the sole run or the chronologically final slice of a split turn. */
    isTailRun?: boolean;
    pending?: boolean;
    settledSteps?: boolean;
    /** Level 2 already discloses this turn's steps. */
    inSilentFold?: boolean;
    /** Settled native rows owned by this reply's single pre-prose fold. */
    leadingStops?: readonly TurnPathStop[];
    renderLeadingRows?(): Element;
    send?: import("@otk/client").TranscriptReply["send"];
    /** The session's Prompt Ledger projection, for this prompt's bubble. */
    prompt?: Pick<import("@otk/client").PromptLedgerView, "view" | "run">;
    recovery?: "recovering" | "unavailable";
    onRetryRecovery?(): void;
    metadata?: import("@otk/protocol").AssistantMessage | null;
    usage?: Usage;
    summary?: import("@otk/protocol").Derived<UsageSummary>;
    openUsage?(): () => void;
    completion?: FooterCompletion;
    usageError?(): import("@otk/client").FailureValue | undefined;
    prefs: Preferences;
    directory?: string;
    permissions: PermissionRequest[];
    paneWidth?: number;
    onOpenChild(id: string): void;
    queued: boolean;
    sessionIdle?: boolean;
    /** Saved presentation has no live-history mutation or usage actions. */
    readOnly?: boolean;
    /** Render captured work with the existing part renderers, not a live panel. */
    inlineWork?: boolean;
    presentation?: MessagePresentation;
    control?(control: MessageControl): (() => void) | void;
    copySource?(
      id: string,
      text: (part: Part) => string | undefined,
    ): Promise<void> | undefined;
    residentCopySource?(
      id: string,
      text: (part: Part) => string | undefined,
    ): string | undefined;
    copyIncomplete?: boolean;
    /** The transcript's one in-flow progress for an active native record. */
    activeRecord?: boolean;
    /** Whether the continuous turn-path spine links into this row from above/below. */
    connectAbove?: boolean;
    connectBelow?: boolean;
    /** Slice-scoped spine work when this message is one slice of a split turn. */
    stepWork?: WorkRuns;
    /** Full reply segments for failure-recovery checks across split slices. */
    fullSegments?: readonly import("@otk/client").TranscriptReply["segments"][
      number
    ][];
    work?: {
      runs: WorkRuns;
      shown: boolean;
      action(run?: string): import("@otk/client").ActionControl;
      onFeedback: NonNullable<Parameters<typeof WorkStrip>[0]["onFeedback"]>;
    };
  },
): import("solid-js").Element {
  const { parts } = useUiRegistries();
  const { commands } = useCommandPorts();
  const pathSemantics = usePathSemantics();
  const layout = createMessageLayout();
  const sourceID = (part: Part) => layout.source(part.id) ?? props.message.id;
  const stepRuns = () => props.stepWork ?? props.work?.runs;
  const partFailure = (part: Part) => {
    const runs = stepRuns();
    if (runs) return runs.failureOf(part.id);
    framing();
    return layout.failure(part.id);
  };
  const recordTime = (part: Part) => {
    const record = partFailure(part)?.facts?.record;
    if (record) {
      return props.sourceTime?.(record.messageID) ??
        (props.message.role === "context" &&
            props.message.id === record.messageID
          ? props.message.time.created
          : undefined);
    }
    return props.message.role === "context"
      ? props.sourceTime?.(sourceID(part)) ??
        (sourceID(part) === props.message.id
          ? props.message.time.created
          : undefined)
      : undefined;
  };
  const segments = () =>
    props.segments ??
      [{
        messageID: props.message.id,
        parts: props.message.parts,
        ...(props.message.role === "assistant"
          ? {
            agent: props.message.agent,
            turnID: props.message.replyTo ?? props.message.id,
            model: props.message.model,
            time: props.message.time,
          }
          : {}),
      }];
  const questionCalls = createMemo(() =>
    props.questionCalls ??
      (props.message.role === "assistant" && !props.inlineWork
        ? settledQuestionCalls(segments())
        : [])
  );
  const hasEndContent = () => questionCalls().length > 0;
  const framing = createMemo(() =>
    layout.update(
      props.ownerID ?? props.message.id,
      messageLayoutRole(props.message),
      segments(),
      JSON.stringify([props.prefs, props.runStatus]),
      (part) =>
        messagePartPresentation(
          part,
          parts.presentation(part, props.prefs),
          props.runStatus,
        ),
      props.inlineWork,
    )
  );
  const frames = () => framing().frames;
  const failureTime = (part: Part) => {
    const id = partFailure(part)?.facts?.record?.messageID ??
      sourceID(part);
    const time = props.sourceOutcomeTime?.(id) ??
      (id === props.message.id && props.message.role !== "user"
        ? props.message.outcomeTime
        : undefined);
    return time?.state === "known" && time.at !== outcomeAt()
      ? time.at
      : undefined;
  };
  const userBubble = () => framing().userBubble;
  const prompt = () => framing().prompt;
  const identity = () => ({
    ownerID: props.ownerID,
    sidecarId: props.sidecarId,
    sessionID: props.message.sessionID,
    label: props.sessionTitle,
    messageID: props.message.id,
    directory: props.directory,
  });
  let footerControl: VirtualListControl | undefined;
  const revealFooter = async () => {
    await footerControl?.reveal("footer", { align: "nearest", intent: "user" });
  };
  let usageControl: { open(): void } | undefined;
  const replySource = (source: () => ReplyAgentSource) => (
    <ReplyStart
      source={{
        ...source(),
        timing: presentation().time?.timing,
        outcomeTime: presentation().time?.outcome,
      }}
      sessionID={props.message.sessionID}
    />
  );
  contentOwner(identity, {
    get usage() {
      return props.openUsage
        ? async () => {
          await revealFooter();
          usageControl?.open();
        }
        : undefined;
    },
  });
  const assistant = () =>
    props.metadata === null ? undefined : props.metadata ??
      (props.message.role === "assistant" ? props.message : undefined);
  const text = () =>
    (assistant()?.parts ?? props.message.parts).map((part) =>
      parts.presentation(part, props.prefs).text
    ).filter(Boolean).join("\n\n");
  let article!: HTMLElement;
  let bubble: HTMLDivElement | undefined;
  onSettled(() =>
    props.control?.({
      reveal() {
        (prompt() && bubble ? bubble : article).focus({ preventScroll: true });
      },
      revealFooter,
    })
  );
  const projectText = (part: Part) =>
    parts.presentation(part, props.prefs).text;
  const copySource = createMemo(() =>
    props.residentCopySource
      ? props.residentCopySource(props.message.id, projectText)
      : text()
  );
  const copy = bindReplyCopy(
    copySource,
    () =>
      props.readOnly || prompt()
        ? undefined
        : props.copySource?.(props.message.id, projectText),
  );
  // A prompt's one view, whatever its kind: the ledger's record, else its
  // history (D116).
  const promptBubble = () => {
    if (!prompt()) return;
    const owned = props.prompt?.view(props.message.id, text());
    if (owned) return owned;
    return historyPromptView({
      text: text(),
      origin: props.message.role === "user" ? props.message.origin : undefined,
      nativePending: props.message.role === "user" &&
        (!!props.message.inbox || props.queued),
      sessionIdle: props.sessionIdle,
      nativeInbox: props.message.role === "user"
        ? props.message.inbox
        : undefined,
    });
  };
  const runPrompt = (key: import("@otk/client").PromptActionKey) =>
    props.prompt?.run(props.message.id, key);
  const target = () => {
    const view = promptBubble();
    if (view) {
      // Copy uses the prompt's own text in every state, never a history read.
      return {
        ...identity(),
        text: text(),
        prompt: view.actions,
        lastID: props.lastID ?? props.message.id,
        completed: false,
        queued: !view.actions.revert.enabled,
        recall: view.actions.recall.enabled
          ? () => runPrompt("recall")
          : undefined,
      };
    }
    return {
      ...(prompt()
        ? { ...identity(), text: framing().copyable ? text() : undefined }
        : replyCopyTarget(
          identity(),
          !!props.copyIncomplete || framing().copyable,
          copy,
        )),
      lastID: props.lastID ?? props.message.id,
      completed: isAssistantTerminal(props.message),
      queued: !!props.queued,
    };
  };
  const presentation = createMemo(
    function presentMessage(): MessagePresentation {
      const value = props.presentation ?? messagePresentation(
        props.message,
        props.summary,
        "live",
        props.activeRecord,
        { segments: segments() },
      );
      const timing = props.turnTiming;
      if (!timing) return value;
      const settled = timing.state === "known" ||
        timing.state === "unknown" && timing.terminal;
      const end = timing.state === "active" ? undefined : timing.end;
      return {
        ...value,
        streaming: settled ? false : value.streaming,
        progress: settled ? false : value.progress,
        time: {
          timing,
          ...(end !== undefined
            ? { outcome: { state: "known", at: end, source: "part" } }
            : {}),
        },
      };
    },
  );
  const agents = createMemo(() =>
    presentation().agentSummary ?? replyAgentSummary(props.message, segments())
  );
  const streaming = () => presentation().streaming;
  const progress = () => presentation().progress;
  const outcomeAt = () => messageOutcomeAt(presentation().time);
  const runLine = () => (
    <ReplyRunStatus status={props.runStatus} openWork={props.openRunWork} />
  );
  const replyStartedAt = () =>
    presentation().time?.timing?.start ?? props.message.time.created;
  const replyDurationMs = () => {
    const timing = presentation().time?.timing;
    return timing?.state === "known" ? timing.workingMs : undefined;
  };
  const isTailRun = () => props.isTailRun !== false;
  const turnPath = createMemo(() =>
    assistant()
      ? projectReplyTurnPath({
        ownerID: props.ownerID ?? props.message.id,
        segments: segments(),
        replySegments: props.fullSegments,
        runs: stepRuns()?.runs,
        runStatus: props.runStatus,
        isTailRun: isTailRun(),
        showWorkStrip: !!props.work?.runs.showStrip,
        workSummary: props.work?.runs.summary,
        workActionText: props.work?.runs.actionText,
        replyPreview: text(),
        replyStartedAt: replyStartedAt(),
        replyDurationMs: replyDurationMs(),
      })
      : undefined
  );
  const beforeStops = createMemo(() =>
    preReplyTurnPathStops(props.leadingStops, turnPath()?.before)
  );
  const endFailedRuns = createMemo(function visibleEndFailedRuns() {
    return selectExecutionStoppingFailures(props.work?.runs.failed ?? [], {
      runStatus: props.runStatus,
      segments: props.fullSegments ?? segments(),
    });
  });
  const hasFailedRuns = () =>
    !!(props.work?.runs.showStrip && endFailedRuns().length);
  const hasRunLine = () => isTailRun() && hasVisibleRunStatus(props.runStatus);
  const hasVisibleEndRow = () =>
    !!turnPath()?.end &&
    (isTailRun() || !!(props.work?.runs.showStrip && props.work));
  const readToolDetail = useToolDetail();
  const openSkill = (skill: TurnPathSkill) => {
    void commands.run("dialog.open", {
      id: "skill-preview",
      input: {
        ...skill,
        detail: skill.collapsed && skill.partID
          ? readToolDetail?.(skill.messageID, skill.partID)
          : undefined,
        sessionDirectory: props.directory,
        pathSemantics: pathSemantics(),
        identity: identity(),
      },
    });
  };
  const settledSteps = createMemo(() =>
    props.settledSteps ?? isReplyTurnSettled(
      props,
      summarizeReplyCollapseFacts(segments()).live,
    )
  );
  function canCompactSteps(stops: readonly TurnPathStop[]): boolean {
    return !props.inSilentFold && shouldCompactTurnSteps(settledSteps(), stops);
  }
  function StepRun(run: {
    position: "before" | "after";
    stops: readonly TurnPathStop[];
    connectAbove: boolean;
    connectBelow: boolean;
    tailGap?: "message";
  }): Element {
    const owner = () => `${props.ownerID ?? props.message.id}:${run.position}`;
    const segments = createMemo(() => {
      if (!run.stops.length) return [];
      if (props.inSilentFold) {
        return [{ kind: "visible" as const, stops: [...run.stops] }];
      }
      return partitionProgressiveTurnSteps(
        run.stops,
        settledSteps(),
        owner(),
      ).segments;
    });
    const leadingSegment = createMemo(() =>
      firstLeadingTurnPathSegment(segments(), props.leadingStops)
    );
    function stepRows(
      stops: () => readonly TurnPathStop[],
      connectAbove: () => boolean,
      connectBelow: () => boolean,
      renderLeading: () => boolean,
      tailGap: () => "message" | undefined,
    ): Element {
      const leadingIDs = () =>
        new Set(props.leadingStops?.map((stop) => stop.id));
      const ownStops = () =>
        props.renderLeadingRows
          ? stops().filter((stop) => !leadingIDs().has(stop.id))
          : stops();
      const hasLeadingRows = () =>
        stops().some((stop) => leadingIDs().has(stop.id));
      return (
        <>
          <Show when={renderLeading()}>{props.renderLeadingRows?.()}</Show>
          <For each={ownStops()} keyed={(stop) => stop.id}>
            {(stop, index) => {
              const first = () =>
                !connectAbove() && !hasLeadingRows() && index() === 0;
              const last = () =>
                !connectBelow() && index() === ownStops().length - 1;
              const rowTailGap = () =>
                tailGap() && index() === ownStops().length - 1
                  ? tailGap()
                  : undefined;
              return (
                <Show
                  when={stop().kind === "skill"}
                  fallback={
                    <TurnPathChipStop
                      stop={stop()}
                      first={first()}
                      last={last()}
                      tailGap={rowTailGap()}
                      onOpenChild={props.onOpenChild}
                      renderRecords={stop().records?.length
                        ? () => (
                          <TurnPathRecordList
                            stopID={stop().id}
                            records={stop().records ?? []}
                            identity={identity()}
                            prefs={props.prefs}
                          />
                        )
                        : undefined}
                    />
                  }
                >
                  <TurnPathSkillStop
                    stop={stop()}
                    first={first()}
                    last={last()}
                    tailGap={rowTailGap()}
                    onOpenSkill={openSkill}
                  />
                </Show>
              );
            }}
          </For>
        </>
      );
    }
    return (
      <For
        each={segments()}
        keyed={(segment) =>
          segment.kind === "fold"
            ? segment.key
            : `visible:${segment.stops[0]?.id ?? ""}`}
      >
        {(segment, index) => {
          const above = () => run.connectAbove || index() > 0;
          const below = () =>
            run.connectBelow || index() < segments().length - 1;
          const segmentTailGap = () =>
            index() === segments().length - 1 ? run.tailGap : undefined;
          const renderLeading = () => index() === leadingSegment();
          const foldSegment = () => {
            const current = segment();
            return current.kind === "fold" ? current : undefined;
          };
          return (
            <Show
              when={foldSegment()}
              fallback={stepRows(
                () => segment().stops,
                above,
                below,
                renderLeading,
                segmentTailGap,
              )}
            >
              {(fold) => (
                <TurnPathStepFold
                  owner={fold().key}
                  stops={fold().stops}
                  connectAbove={above()}
                  connectBelow={below()}
                >
                  {() =>
                    stepRows(
                      () => fold().stops,
                      () => true,
                      below,
                      renderLeading,
                      segmentTailGap,
                    )}
                </TurnPathStepFold>
              )}
            </Show>
          );
        }}
      </For>
    );
  }
  function hasMessageBody() {
    return frames().some((frame) => frame.groups.length > 0);
  }
  function showEmptyProsePlaceholder() {
    const path = turnPath();
    return shouldShowEmptyProsePlaceholder({
      hasTurnPath: !!path,
      settled: settledSteps(),
      isTailRun: isTailRun(),
      streaming: streaming(),
      progress: progress(),
      hasMessageBody: hasMessageBody(),
      hasEndContent: hasEndContent(),
      hasRecovery: !!props.recovery,
      hasActivity: !!path &&
        (path.before.length > 0 || path.after.length > 0 ||
          (stepRuns()?.actions ?? 0) > 0),
    });
  }
  function showReplyRow() {
    const path = turnPath();
    return shouldShowReplyRow({
      hasTurnPath: !!path,
      hasMessageBody: hasMessageBody(),
      hasEndContent: hasEndContent(),
      progress: progress(),
      hasRecovery: !!props.recovery,
      showEmptyProsePlaceholder: showEmptyProsePlaceholder(),
      hasFoldedSteps: !!path &&
        (canCompactSteps(beforeStops()) || canCompactSteps(path.after)),
    });
  }
  const spine = createMemo(() =>
    replySpineTopology({
      connectAbove: !!props.connectAbove,
      connectBelow: !!props.connectBelow,
      beforeCount: beforeStops().length,
      hasReplyRow: showReplyRow(),
      afterCount: turnPath()?.after.length ?? 0,
      questionCount: questionCalls().length,
      endFailedCount: hasFailedRuns() ? endFailedRuns().length : 0,
      hasRunLine: hasRunLine(),
      hasEndRow: hasVisibleEndRow(),
    })
  );
  function MessageBody(): Element {
    return (
      <>
        <For each={frames()} keyed={(frame) => frame.id}>
          {(frame) => (
            <MessageBodyFrame
              transcript={frame().transcript}
              user={userBubble()}
              uncommitted={isUncommittedPromptView(promptBubble())}
              created={!frame().transcript && userBubble()}
              ref={(element) => {
                // Parts may arrive after this frame mounts. Keep its reference
                // independently of the current prompt projection.
                if (!frame().transcript) {
                  bubble = element;
                }
              }}
              focusable={!frame().transcript && !!prompt()}
            >
              <ContentWindow
                items={frame().groups}
                intrinsic={userBubble() && !frame().transcript}
                scope={frame().id}
                key={(group) => group.id}
                measurementKey={!frame().transcript && !userBubble()
                  ? (group) =>
                    `${group.id}:${
                      partGroupHasNext(frame().groups, group.id) ? 1 : 0
                    }`
                  : undefined}
                label="Reply segments"
                role="segment"
                render={(group) => (
                  <Show
                    when={!frame().transcript && !userBubble()}
                    fallback={
                      <PartsView
                        parts={group().parts}
                        prefs={props.prefs}
                        directory={props.directory}
                        permissions={props.permissions}
                        onOpenChild={props.onOpenChild}
                        user={props.message.role === "user"}
                        streaming={streaming()}
                        pending={props.pending}
                        sourceID={sourceID}
                        recordTime={recordTime}
                        failureTime={failureTime}
                      />
                    }
                  >
                    <div
                      class={[
                        "otk-message-part-group",
                        {
                          "has-next": partGroupHasNext(
                            frame().groups,
                            group().id,
                          ),
                        },
                      ]}
                    >
                      <PartsView
                        parts={group().parts}
                        prefs={props.prefs}
                        directory={props.directory}
                        permissions={props.permissions}
                        onOpenChild={props.onOpenChild}
                        user={props.message.role === "user"}
                        streaming={streaming()}
                        pending={props.pending}
                        sourceID={sourceID}
                        recordTime={recordTime}
                        failureTime={failureTime}
                      />
                    </div>
                  </Show>
                )}
              />
              <Show when={progress() && frame().id === frames().at(-1)?.id}>
                <ResponseProgress />
              </Show>
            </MessageBodyFrame>
          )}
        </For>
        <Show when={progress() && !frames().length}>
          <ResponseProgress />
        </Show>
        <Show when={props.recovery}>
          <FeedbackStatus
            feedback={props.recovery === "unavailable"
              ? {
                kind: "info",
                text: "Response unavailable",
                action: props.onRetryRecovery
                  ? { label: "Retry response", run: props.onRetryRecovery }
                  : undefined,
              }
              : { kind: "pending", text: "Refreshing response..." }}
          />
        </Show>
      </>
    );
  }
  return (
    <ContentIdentityProvider value={identity()}>
      <article
        ref={[
          (element) => {
            article = element;
          },
          contextTarget(() => {
            const kind = props.readOnly
              ? "saved-message"
              : prompt()
              ? "prompt"
              : "reply";
            if (kind === "reply") copy.prepare();
            return { kind, data: target() };
          }),
        ]}
        class={["otk-message", {
          "otk-user-message": userBubble(),
          "has-turn-path-below": !!assistant() && !!props.connectBelow,
        }]}
        onPointerEnter={copy.prepare}
        onFocusIn={copy.prepare}
        data-message={props.message.id}
        role={props.articleLabel ? "article" : undefined}
        aria-label={props.articleLabel}
        data-role={props.message.role}
        data-send-state={promptBubble()?.sendState === "failed"
          ? "failed"
          : props.send?.phase}
        data-send-key={props.send?.intent.key}
        aria-description={promptBubble()?.description}
        tabindex="-1"
      >
        <Show when={turnPath()} fallback={<MessageBody />}>
          {(path) => (
            <TurnPath>
              <StepRun
                position="before"
                stops={beforeStops()}
                connectAbove={spine().before.connectAbove}
                connectBelow={spine().before.connectBelow}
                tailGap={spine().before.tailMessageGap ? "message" : undefined}
              />
              <Show when={showReplyRow()}>
                <TurnPathRow
                  kind="reply"
                  stop={path().reply}
                  first={spine().reply.first}
                  last={spine().reply.last}
                  tailGap={spine().reply.tailMessageGap ? "message" : undefined}
                >
                  <MessageBody />
                  <Show when={showEmptyProsePlaceholder()}>
                    <TurnPathEmpty />
                  </Show>
                </TurnPathRow>
              </Show>
              <StepRun
                position="after"
                stops={path().after}
                connectAbove={spine().after.connectAbove}
                connectBelow={spine().after.connectBelow}
                tailGap={spine().after.tailMessageGap ? "message" : undefined}
              />
              <For each={questionCalls()} keyed={(call) => call.callID}>
                {(call, index) => (
                  <QuestionCallRecord
                    call={call()}
                    first={spine().questions[index()]?.first}
                    last={spine().questions[index()]?.last}
                    tailGap={spine().questions[index()]?.tailMessageGap
                      ? "message"
                      : undefined}
                  />
                )}
              </For>
            </TurnPath>
          )}
        </Show>
        <Show when={promptBubble()}>
          {(view) => (
            <PromptBubble
              at={props.message.time.created}
              view={view()}
              target={target()}
              readOnly={props.readOnly}
              run={runPrompt}
              metadata={
                <Show when={props.answerLabel}>
                  <ChromeMeta>{props.answerLabel}</ChromeMeta>
                </Show>
              }
            />
          )}
        </Show>
        <Show
          when={assistant() &&
              (hasVisibleEndRow() || hasFailedRuns() || hasRunLine())
            ? assistant()
            : undefined}
          fallback={
            <Show when={isTailRun() && props.runStatus?.state === "failed"}>
              <div class="otk-reply-end">{runLine()}</div>
            </Show>
          }
        >
          {(message) => {
            return (
              <ContentWindow
                items={["footer"]}
                key={(key) => key}
                label="Reply metadata"
                scope={props.ownerID ? `${props.ownerID}:metadata` : undefined}
                role="metadata"
                control={(control) => {
                  footerControl = control;
                }}
                render={() => (
                  <div class="otk-reply-end">
                    <Show
                      when={props.work?.runs.showStrip && props.work}
                    >
                      {(work) => (
                        <For
                          each={endFailedRuns()}
                          keyed={(run) => run.key}
                        >
                          {(run, index) => {
                            const show = () => {
                              const port = work();
                              reportAction(
                                port.action(run().key),
                                port.onFeedback,
                              )();
                            };
                            return (
                              <TurnPathRow
                                kind="error"
                                stop={turnPathErrorStop(
                                  props.ownerID ?? props.message.id,
                                  run(),
                                )}
                                first={spine().endFailedRuns[index()]?.first}
                                last={spine().endFailedRuns[index()]?.last}
                                tailGap={spine().endFailedRuns[index()]
                                    ?.tailMessageGap
                                  ? "message"
                                  : undefined}
                                onBeadClick={show}
                              >
                                <Show
                                  when={run().repeatedFailure}
                                  fallback={
                                    <FeedbackStatus
                                      feedback={workFailureFeedback(
                                        run(),
                                        show,
                                      )}
                                      fullReason
                                      signal={false}
                                    />
                                  }
                                >
                                  {(failure) => (
                                    <InlineWorkFailureGroup
                                      run={run()}
                                      failure={failure()}
                                      signal={false}
                                      action={
                                        <ActionButton
                                          action={work().action(run().key)}
                                          class="otk-work-failure-show"
                                          title="Show in Work log"
                                          onFeedback={(outcome) =>
                                            work().onFeedback(outcome)}
                                        >
                                          Show in Work log
                                        </ActionButton>
                                      }
                                    />
                                  )}
                                </Show>
                              </TurnPathRow>
                            );
                          }}
                        </For>
                      )}
                    </Show>
                    <Show when={hasRunLine()}>
                      <TurnPathRow
                        kind="event"
                        rail={spine().runLine.rail}
                        first={spine().runLine.first}
                        last={spine().runLine.last}
                        tailGap={spine().runLine.tailMessageGap
                          ? "message"
                          : undefined}
                      >
                        {runLine()}
                      </TurnPathRow>
                    </Show>
                    <Show
                      when={isTailRun()}
                      fallback={
                        <Show when={props.work?.runs.showStrip && props.work}>
                          {(work) => (
                            <TurnPathRow
                              kind="end"
                              stop={turnPath()?.end}
                              first={spine().end.first}
                              last={spine().end.last}
                              tailGap={spine().end.tailMessageGap
                                ? "message"
                                : undefined}
                              onBeadClick={replyEndBeadClick(
                                props.work?.runs.showStrip,
                                props.openRunWork,
                              )}
                            >
                              <span
                                ref={sourceRegion(() =>
                                  props.lastID ?? props.message.id
                                )}
                              >
                                <WorkStrip
                                  inline
                                  runs={work().runs}
                                  shown={work().shown}
                                  action={(run) => work().action(run)}
                                  onFeedback={(outcome) =>
                                    work().onFeedback(outcome)}
                                />
                              </span>
                            </TurnPathRow>
                          )}
                        </Show>
                      }
                    >
                      <TurnPathRow
                        kind="end"
                        stop={turnPath()?.end}
                        first={spine().end.first}
                        last={spine().end.last}
                        tailGap={spine().end.tailMessageGap
                          ? "message"
                          : undefined}
                        onBeadClick={replyEndBeadClick(
                          props.work?.runs.showStrip,
                          props.openRunWork,
                        )}
                      >
                        <MessageFooter
                          whole
                          completion={props.completion}
                          leading={
                            <Show when={agents().leading}>
                              {(source) => (
                                <MetaItem>{replySource(source)}</MetaItem>
                              )}
                            </Show>
                          }
                          ref={sourceRegion(() =>
                            props.lastID ?? props.message.id
                          )}
                          at={outcomeAt()}
                          actions={!props.readOnly
                            ? { kind: "reply", target: target() }
                            : undefined}
                          duration={
                            <Show
                              when={presentation().time?.timing ||
                                presentation().time?.fallback}
                            >
                              <MetaItem>
                                <TimeValue
                                  class="otk-turn-time"
                                  value={messageTimeValue(presentation().time)}
                                />
                              </MetaItem>
                            </Show>
                          }
                          work={
                            <Show
                              when={props.work?.runs.showStrip && props.work}
                            >
                              {(work) => (
                                <MetaItem rank={3} required compactInPlace>
                                  <WorkStrip
                                    inline
                                    runs={work().runs}
                                    shown={work().shown}
                                    action={(run) =>
                                      work().action(run)}
                                    onFeedback={(outcome) =>
                                      work().onFeedback(outcome)}
                                  />
                                </MetaItem>
                              )}
                            </Show>
                          }
                        >
                          <Show
                            when={formatAssistantModelLabel(message().model)}
                          >
                            {(label) => (
                              <MetaItem>
                                <span>{label()}</span>
                              </MetaItem>
                            )}
                          </Show>
                          <Show when={presentation().usage}>
                            {(usage) => (
                              <MetaItem
                                rank={2}
                                compactInPlace
                                required={!!props.openUsage}
                              >
                                <TurnUsage
                                  usage={usage()}
                                  detail={() => props.usage}
                                  error={props.usageError}
                                  open={props.openUsage}
                                  control={(control) => {
                                    usageControl = control;
                                  }}
                                  showCost={props.prefs.showCost}
                                />
                              </MetaItem>
                            )}
                          </Show>
                          <For each={presentation().facts} keyed={false}>
                            {(fact) => (
                              <MetaItem>
                                <Show
                                  when={metaTextToken(fact())}
                                  fallback={
                                    <span>{metaTextString(fact())}</span>
                                  }
                                >
                                  {(count) => (
                                    <UsageTokenCount
                                      count={count()}
                                      reserveLabelSpace
                                    />
                                  )}
                                </Show>
                              </MetaItem>
                            )}
                          </For>
                          <Show when={message().interrupted}>
                            <MetaItem>
                              <span>interrupted</span>
                            </MetaItem>
                          </Show>
                          {/* Fit turn-level metadata before the other agent facts. */}
                          <For
                            each={agents().additional}
                            keyed={(source) => source.agent}
                          >
                            {(source) => (
                              <MetaItem>{replySource(source)}</MetaItem>
                            )}
                          </For>
                        </MessageFooter>
                      </TurnPathRow>
                    </Show>
                  </div>
                )}
              />
            );
          }}
        </Show>
      </article>
    </ContentIdentityProvider>
  );
}
