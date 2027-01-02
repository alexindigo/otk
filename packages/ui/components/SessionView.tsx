// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { randomID } from "@otk/protocol";
import "./SessionView.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import {
  isAssistantTerminal,
  isCancellation,
  isRealPrompt,
} from "@otk/protocol";
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  type Element,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type {
  ContentSession,
  DisclosureCategory,
  IndexEntry,
  Message as OtkMessage,
  ModelCatalog,
  Part,
  PermissionRequest,
  RevertInfo,
  TranscriptPaintWitness,
} from "@otk/protocol";
import Message, { type MessageControl } from "./Message.tsx";
import SessionBoundary from "./SessionBoundary.tsx";
import ActivityGroup from "./ActivityGroup.tsx";
import { activityGroupUsesSpine } from "./activity-group.ts";
import { TurnPathInterval } from "./TurnPath.tsx";
import TurnPathFold, { TurnPathStepFold } from "./TurnPathFold.tsx";
import {
  equalTurnPathConnections,
  intervalRecordCategory,
  projectIntervalStops,
  turnPathRowConnectionsByKey,
} from "./turn-path.ts";
import {
  activeTurnKey,
  createSessionActivityCut,
  overlayTurnPathCollapse,
  projectTurnActivity,
  resolveTranscriptAnchor,
  type SessionActivityCut,
  silentTurnFoldRowKeys,
  turnPathRevealOwner,
  visibleTurnPathKeys,
} from "@otk/client";
import RecordList from "./RecordList.tsx";
import RecordKinds from "./RecordKinds.tsx";
import {
  draftHasInput,
  recordKindDisclosure,
  resolveSessionSelectionContext,
} from "@otk/client";
import {
  activeProgressRecord,
  commandProgress,
  projectQuestionTranscript,
} from "@otk/client";
import QuestionTurnMessages from "./QuestionTurnMessages.tsx";
import { PathProvider } from "./PathProvider.tsx";
import Prompt from "./Prompt.tsx";
import ComposerTakeovers, { InlineTakeovers } from "./ComposerTakeovers.tsx";
import type { Preferences } from "@otk/protocol";
import RevertGroup, { RevertConfirmation } from "./RevertGroup.tsx";
import SavedBranches, { SavedBranchNotice } from "./SavedBranches.tsx";
import ComposerNotice from "./ComposerNotice.tsx";
import { StoppedExecutionNotice } from "./ExecutionNotice.tsx";
import OperationFeedback from "./OperationFeedback.tsx";
import DraftRecoveryNotice from "./DraftRecoveryNotice.tsx";
import QueuedPromptNotice from "./QueuedPromptNotice.tsx";
import PaneState from "./PaneState.tsx";
import PaneHero from "./PaneHero.tsx";
import { metaList } from "./ChromeMeta.tsx";
import type { SessionPresentation } from "../state/session-presentation.ts";
import { useSessionPorts } from "../registries/session.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import type { PartPresentation } from "../registries/renderers.ts";
import type { ComposerDockHost } from "../registries/shell.ts";
import { workOpenAction, workOpenTarget } from "../features/work.tsx";
import { reportAction } from "../features/content-target.ts";
import type { WorkSessionActions } from "../features/work-ports.ts";
import SessionError from "./SessionError.tsx";
import {
  createRevertRecordProjection,
  createTranscriptInteraction,
  createTranscriptProjection,
  type FailureValue,
  reconcileKeyed,
  replyKey,
  RequestFailure,
  revertFlowBoundary,
  revertRecordKey,
  savedBranchMatches,
  sessionResult,
  type SessionUsageOwner,
  type TranscriptOwner,
  type TranscriptPresence,
  type TranscriptReply,
} from "@otk/client";
import {
  followViewport,
  sourceViewport,
  type ViewportSnapshot,
} from "./viewport.ts";
import JumpToLatest from "./JumpToLatest.tsx";
import {
  POPOVER_BLOCK_CLEARANCE,
  POPOVER_BLOCK_START,
} from "./surface/Popover.tsx";
import { highlightingScope } from "../highlight/client.ts";
import {
  HighlightProvider,
  transcriptHighlightLease,
} from "../highlight/context.tsx";
import type { Draft, DraftChange } from "./prompt/model.ts";
import type { PromptProps } from "../registries/prompt.ts";
import {
  commandHints,
  ownedAction,
  ownedCommand,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import {
  replySourceIncomplete,
  TranscriptContext,
} from "../features/transcript-context.tsx";
import { contextTarget } from "./context-target.ts";
import VirtualList, {
  type VirtualListControl,
  windowPath,
} from "./VirtualList.tsx";
import TranscriptGap from "./TranscriptGap.tsx";
import { activityRecord } from "./activity-record.ts";
import FeedbackStatus from "./FeedbackStatus.tsx";
import ActionButton from "./ActionButton.tsx";
import { messagePartPresentation } from "./message-layout.ts";
import {
  bridgeGapRun,
  projectRenderableTranscriptRows,
  stagedRevertRevealKey,
  transcriptRowMeasurementKey,
} from "./transcript-rows.ts";
import { transcriptOpeningReady } from "./transcript-opening.ts";
import {
  tailNewerPresentation,
  transcriptAriaBusy,
} from "./transcript-status.ts";
import ProgressStatus from "./ProgressStatus.tsx";
export { tailNewerPresentation } from "./transcript-status.ts";
import {
  createTranscriptPaintReporter,
  intersectsViewport,
  observeTranscriptPaint,
  shouldAutoResyncPaintDrift,
  transcriptPaintFailed,
} from "./transcript-paint.ts";
export default function SessionView(props: {
  sidecarId?: string;
  info?: ContentSession;
  label: string;
  projectLabel?: string;
  presence?: TranscriptPresence;
  initialLoad?: string;
  messages?: OtkMessage[];
  transcript?: TranscriptOwner;
  latestPrompt?: import("@otk/protocol").LatestPrompt;
  sessionSelectionPending?: boolean;
  onPaintFailure?(witness: TranscriptPaintWitness): void;
  catalog?: ModelCatalog;
  usageOwner?: SessionUsageOwner;
  work?: WorkSessionActions;
  entry?: IndexEntry;
  openUsage?(turnID: string): () => void;
  usageError?(turnID: string): FailureValue | undefined;
  loading: boolean;
  continuity?: "loading" | "ready" | "missing";
  paging: boolean;
  exhausted: boolean;
  presentation: SessionPresentation;
  draft: Draft;
  composerCollapsed?: boolean;
  onJoinComposer?(): void;
  composerSuspended?: boolean;
  connected: boolean;
  dockHost?: ComposerDockHost;
  executionOwner?: import("@otk/client").ExecutionIndicator;
  ownerDetails?: import("@otk/client").OwnerDetails;
  onManageOwnerProviders?(): void;
  onOpenOwnerDrain?(owner: import("@otk/client").ExecutionIndicator): void;
  onStartOwner?: import("@otk/client").ActionControl;
  displayMenu?: Element;
  transcriptOverlay?: Element;
  prefs: Preferences;
  permissions: PermissionRequest[];
  onOpenChild(id: string): void;
  revert: RevertInfo | null;
  rollback?: import("@otk/client").SessionRevert;
  branchHistory?: import("@otk/client").BranchHistory;
  strip?: import("@otk/client").RevertStrip;
  busy: boolean;
  activityCut?: SessionActivityCut;
  resumingQueue?: boolean;
  onOlder(): Promise<void>;
  onDraft(value: DraftChange): Draft;
  captureDraftWriter?: PromptProps["captureDraftWriter"];
  captureSend?: PromptProps["captureSend"];
  draftRecoveries?: readonly import("@otk/client").DraftRecovery[];
  draftRecoveryDestination?: string;
  onPrompt: PromptProps["onSubmit"];
  activity: PromptProps["activity"];
  deliveryVerdict?: PromptProps["deliveryVerdict"];
  onStop: PromptProps["onStop"];
  isDraft?: boolean;
  waitingExecution?: boolean;
  waitingNotice?: Element;
  discardDraft?: import("@otk/client").ActionControl;
  sendingUnavailable?: string;
  /** Whether normal prompts can enter the durable Prompt Ledger while reconnecting. */
  canEnqueue?: boolean;
}): Element {
  const writeDraft = props.onDraft;
  const sessionPorts = useSessionPorts();
  const { composerDocks, parts, takeovers } = useUiRegistries();
  const inlineTakeovers = createMemo(() =>
    takeovers.available(sessionPorts.supports).filter((item) =>
      item.placement === "inline" && (item.active?.(sessionPorts) ?? true)
    )
  );
  const docks = createMemo(() =>
    props.dockHost ? composerDocks.available(sessionPorts.supports) : []
  );
  const auxiliaryVisible = createMemo(() => {
    const host = props.dockHost;
    return !!host && docks().some((dock) => dock.visible(sessionPorts, host));
  });
  const blank = () =>
    props.presence === "empty" && !auxiliaryVisible() &&
    !inlineTakeovers().length;
  const showingLive = () => !props.branchHistory?.state.opened;
  const rollbackPresentation = () => props.presentation.rollback();
  const failures = () => props.presentation.failures();
  const failureTarget = () => ({
    sidecarId: props.sidecarId,
    sessionID: props.info?.id,
    directory: props.info?.directory,
    label: props.info?.title,
  });
  const report = useOperationReporter();
  const revealFailure = (cause: unknown) =>
    report(cause, {
      actionLabel: "Revealing messages",
      target: failureTarget(),
    });
  let noticeControl: { focus(): void } | undefined;
  const revealLifetime = new AbortController();
  onCleanup(() => revealLifetime.abort());
  const highlightLease = createMemo(() =>
    props.transcript ? transcriptHighlightLease(props.transcript) : undefined
  );
  // The selected facade can release its resource before this view and its
  // commands unmount. Keep the compatibility projection valid independently.
  const fallbackProjection = createTranscriptProjection();
  const cut = () =>
    props.activityCut ??
      createSessionActivityCut(undefined, undefined, props.busy);
  const fallback = createMemo(() => {
    fallbackProjection.reset(props.messages ?? []);
    fallbackProjection.busy(cut().ownExecution.active);
    return fallbackProjection.state;
  });
  const interaction = props.transcript?.interaction ??
    createTranscriptInteraction();
  const projection = () => props.transcript?.state ?? fallback();
  const liveReplyKey = createMemo(() =>
    activeTurnKey(
      cut(),
      projection().replyIDs,
      projection().repliesByID,
      projection().queuedIDs,
    )
  );
  const messageIDs = createMemo(() => new Set(projection().messageIDs));
  const hasRecord = (id: string) => messageIDs().has(id);
  const rollbackState = () => rollbackPresentation().recordState;
  const [paintAttempt, setPaintAttempt] = createSignal(0);
  const [paintWitness, setPaintFailure] = createSignal<
    TranscriptPaintWitness
  >();
  const [paintRevision, setPaintRevision] = createSignal(0);
  const revertRecords = createMemo(() => {
    paintAttempt();
    return createRevertRecordProjection();
  });
  const displayedRecords = createMemo(() =>
    revertRecords()(projection(), rollbackState())
  );
  const recordGroups = () => displayedRecords();
  const readMessage = (id: string) => projection().messagesByID[id];
  const liveState = () => props.transcript?.state;
  const count = () => projection().messageIDs.length;
  const revertKey = () => {
    const boundary = revertFlowBoundary(rollbackState());
    return boundary && revertRecordKey(boundary);
  };
  // One in-flow progress per active turn: an unfinished reply owns it;
  // otherwise the turn's newest active native record does.
  const progressRecord = createMemo(() =>
    cut().ownExecution.active ? activeProgressRecord(projection()) : undefined
  );
  const tailNewer = createMemo(() =>
    tailNewerPresentation({
      newerMessages: props.transcript?.state.newerMessages,
      messageCount: count(),
      liveStreaming: liveReplyKey() !== undefined ||
        progressRecord() !== undefined,
      hasPageError: !!(failures().emptyPage || failures().earlierPage),
    })
  );
  const recovery = (
    reply: TranscriptReply,
  ): "recovering" | "unavailable" | undefined => {
    const state = liveState();
    return state?.content.recovering?.find((item) =>
      reply.messageIDs.includes(item.messageID)
    )?.state ?? (state?.recovering.some((item) =>
        reply.messageIDs.includes(item.messageID)
      )
      ? "recovering"
      : undefined);
  };
  const gapRows = createMemo(
    (previous?: NonNullable<ReturnType<typeof liveState>>["gaps"]) => {
      const next = liveState()?.gaps ?? [];
      return reconcileKeyed(previous, next, (gap) => gap.key);
    },
  );
  const gaps = createMemo(() =>
    new Map(gapRows().map((gap) => [gap.key, gap] as const))
  );
  const gapKeys = createMemo(() => new Set(gaps().keys()));
  const [disclosureRevision, reviseDisclosures] = createSignal(0);
  onCleanup(interaction.disclosures.subscribe(
    () => reviseDisclosures((revision) => revision + 1),
    "silent",
  ));
  const partPrefs = createMemo(() => JSON.stringify(props.prefs));
  const presentPart = createMemo(() => {
    partPrefs();
    const values = new WeakMap<Part, PartPresentation>();
    return (part: Part) => {
      let value = values.get(part);
      if (!value) {
        value = parts.presentation(part, props.prefs);
        values.set(part, value);
      }
      return value;
    };
  });
  const renderableRows = createMemo((
    previous: ReturnType<typeof projectRenderableTranscriptRows> | undefined,
  ) => {
    disclosureRevision();
    const state = liveState();
    const prefs = props.prefs;
    return projectRenderableTranscriptRows({
      records: recordGroups(),
      replies: projection().repliesByID,
      read: readMessage,
      interaction,
      prefs,
      present: (part, reply) =>
        messagePartPresentation(
          part,
          presentPart()(part),
          reply.runStatus,
        ),
      recovery,
      confirmationID: props.rollback
        ? props.presentation.confirmationMessageID()
        : undefined,
      progressID: progressRecord(),
      revertKey: revertKey(),
      gapKeys: gapKeys(),
      olderBoundary: state || props.exhausted
        ? undefined
        : projection().messageIDs[0],
      olderPage: state,
      loading: props.loading,
      paging: props.paging,
      continuity: props.continuity,
      exhausted: props.exhausted,
    }, previous);
  });
  const renderableRowCount = () => renderableRows().keys.length;
  const paintFailure = () => renderableRowCount() ? paintWitness() : undefined;
  createEffect(renderableRowCount, (count) => {
    if (!count) setPaintFailure(undefined);
  });
  const boundaryControls = new Map<string, () => void>();
  const intervalControls = new Map<string, (stopID: string) => boolean>();
  const footerCompletion = (key: string) =>
    renderableRows().completions.get(key);
  const recordWindows = new Map<string, VirtualListControl>();
  const recordWindow = (key: string, control: VirtualListControl) => {
    recordWindows.set(key, control);
    return () => {
      if (recordWindows.get(key) === control) recordWindows.delete(key);
    };
  };
  const renderRecords = (
    group: () => import("@otk/client").ActivityGroup,
    one: (key: string) => Element,
    children = () => group().children ?? [],
  ): Element => (
    <RecordList
      items={children()}
      key={(child) => child.key}
      scope={group().key}
      control={(control) => recordWindow(group().key, control)}
      revision={(child) => child.revision}
      outgoing={group().direction === "outgoing"}
      outgoingItem={(child) => child.direction === "outgoing"}
      render={(child) =>
        activityRecord(child, one, () => (
          <ActivityGroup
            group={child()}
            onOpenChild={props.onOpenChild}
            prefs={props.prefs}
            body={() => (
              <RecordList
                items={child().members}
                key={(key) => key}
                scope={child().key}
                control={(control) => recordWindow(child().key, control)}
                revision={(key) => projection().repliesByID[key]?.revision ?? 0}
                outgoing={child().direction === "outgoing"}
                render={(key) => one(key())}
              />
            )}
          />
        ))}
    />
  );
  const completionPort = (key: string, one: (key: string) => Element) => {
    const completion = footerCompletion(key);
    if (!completion) return;
    return {
      key: completion.key,
      body: () => renderRecords(() => footerCompletion(key)!, one),
    };
  };
  const gapKey = (key: string) => gaps().has(key);
  const turnPathCollapse = createMemo(() => {
    const state = liveState();
    const staged = revertKey();
    return overlayTurnPathCollapse(projection().turnPathCollapse, {
      authoritativeActivity: {
        state: cut().ownExecution.state,
        liveReplyKey: liveReplyKey(),
      },
      recovery: state?.content.recovering?.length || state?.recovering.length
        ? (reply) => !!recovery(reply)
        : undefined,
      confirmationID: props.rollback
        ? props.presentation.confirmationMessageID()
        : undefined,
      progressID: progressRecord(),
      revertKey: staged,
      revertKeys: staged ? recordGroups().keys : undefined,
    });
  });
  const displayKeys = createMemo((before?: readonly string[]) =>
    reconcileKeyed(
      before,
      visibleTurnPathKeys(turnPathCollapse(), renderableRows().keys),
      (key) => key,
    )
  );
  function rowConnections(key: string) {
    const member = turnPathCollapse().members.get(key);
    const leadingOwner = turnPathCollapse().leadingOwners.get(key);
    const links = turnPathRowConnectionsByKey({
      keys: member || leadingOwner ? renderableRows().keys : displayKeys(),
      rowKey: key,
      isGap: gapKey,
      revertKey: revertKey(),
      boundaries: renderableRows().boundaries,
      groups: recordGroups().groups,
      replies: projection().repliesByID,
    });
    // The first original row in a disclosed turn follows its toggle, even if
    // that turn originally opened the chain below a user message.
    return member || leadingOwner ? { ...links, connectAbove: true } : links;
  }
  function rowMessageIDs(key: string): readonly string[] {
    const records = recordGroups();
    const rowKeys = [
      ...(turnPathCollapse().leadingWork.get(key)?.rowKeys ?? []),
      key,
    ];
    return rowKeys.flatMap((rowKey) =>
      (records.boundaries[rowKey] ?? records.groups[rowKey]?.members ??
        [rowKey, ...(footerCompletion(rowKey)?.members ?? [])]).flatMap((
          member,
        ) => projection().repliesByID[member]?.messageIDs ?? [])
    );
  }
  function pinRows(keys: readonly string[]) {
    // The virtual fold key can stay the same while another turn joins it.
    // Rebind the native pins before releasing the previous membership.
    function messageIDs() {
      return keys.flatMap((key) => {
        const fold = turnPathCollapse().folds.get(key);
        return (fold ? silentTurnFoldRowKeys(fold) : [key])
          .flatMap(rowMessageIDs);
      });
    }
    return createRoot((dispose) => {
      let ids: readonly string[] = untrack(messageIDs);
      let release = props.transcript?.pin(ids);
      createEffect(messageIDs, (members) => {
        const nextIDs = reconcileKeyed(ids, members, (id) => id);
        if (nextIDs !== ids) {
          ids = nextIDs;
          const next = props.transcript?.pin(ids);
          release?.();
          release = next;
        }
      });
      onCleanup(() => release?.());
      return dispose;
    });
  }
  const renderGroup = (key: string, one: (key: string) => Element) =>
    gapKey(key)
      ? (
        <Show when={gaps().get(key)}>
          {(gap) => (
            <TranscriptGap
              gap={gap}
              onLoad={() =>
                void bridgeGapRun(
                  renderableRows().gapRuns.get(key) ?? [key],
                  (gap) => props.transcript?.bridge(gap),
                  gapRows,
                )}
            />
          )}
        </Show>
      )
      : renderRecord(key, one);
  const renderRecord = (key: string, one: (key: string) => Element) => (
    <Show
      when={key === revertKey()}
      fallback={
        <Show
          when={recordGroups().groups[key]}
          fallback={
            <Show
              when={renderableRows().boundaries.get(key)}
              fallback={one(key)}
            >
              {(view) => (
                <SessionBoundary
                  entry={key}
                  view={view()}
                  members={recordGroups().boundaries[key]}
                  read={readMessage}
                  prefs={props.prefs}
                  sidecarId={props.sidecarId}
                  sessionTitle={props.entry?.title ?? props.info?.title}
                  directory={props.info?.directory}
                  control={(reveal) => {
                    boundaryControls.set(key, reveal);
                    return () => {
                      if (
                        boundaryControls.get(key) === reveal
                      ) boundaryControls.delete(key);
                    };
                  }}
                />
              )}
            </Show>
          }
        >
          {(group) => (
            <RecordKinds
              items={group().children ?? []}
              identity={group().key}
              label="Background records"
              members={(child) => child.members}
              prefs={props.prefs}
              activity={(child) => {
                const reply = projection().repliesByID[child.members[0]];
                const part = reply?.message.parts[0];
                return reply?.message.parts.length === 1 &&
                    !reply.pending &&
                    part?.kind === "external" &&
                    !part.failure
                  ? part.activity
                  : undefined;
              }}
              render={(visible, meta) => {
                const stops = createMemo(() =>
                  projectIntervalStops(
                    group(),
                    projection().repliesByID,
                    undefined,
                    cut().ownExecution.active,
                  )
                );
                const bookkeeping = createMemo(() =>
                  new Set<DisclosureCategory>(
                    stops().flatMap((stop) => {
                      const category = intervalRecordCategory(stop);
                      return category ? [category] : [];
                    }),
                  )
                );
                const visibleIDs = createMemo(() =>
                  new Set(visible().flatMap(({ members }) => members))
                );
                const visibleStops = createMemo(() =>
                  stops().filter((stop) =>
                    !intervalRecordCategory(stop) ||
                    stop.memberIDs?.some((id) => visibleIDs().has(id))
                  )
                );
                const links = createMemo(
                  () => rowConnections(key),
                  { equals: equalTurnPathConnections },
                );
                const identity = () => ({
                  ownerID: group().key,
                  sessionID: sessionPorts.sessionID(),
                  sidecarId: props.sidecarId,
                  directory: props.info?.directory,
                  label: props.entry?.title ?? props.info?.title,
                });
                function intervalRows(connectAbove: () => boolean) {
                  return (
                    <TurnPathInterval
                      stops={visibleStops()}
                      identity={identity()}
                      prefs={props.prefs}
                      progressID={progressRecord()}
                      bookkeeping={bookkeeping().size
                        ? () => meta((category) => bookkeeping().has(category))
                        : undefined}
                      connectAbove={connectAbove()}
                      connectBelow={links().connectBelow}
                      control={(focus) => {
                        intervalControls.set(key, focus);
                        return () => {
                          if (intervalControls.get(key) === focus) {
                            intervalControls.delete(key);
                          }
                        };
                      }}
                      onOpenChild={props.onOpenChild}
                      onOpenSkill={(skill) => {
                        void commandPorts.commands.run("dialog.open", {
                          id: "skill-preview",
                          input: {
                            ...skill,
                            detail: skill.collapsed && skill.partID
                              ? props.transcript?.toolDetail?.(
                                skill.messageID,
                                skill.partID,
                              )
                              : undefined,
                            identity: identity(),
                            sessionDirectory: props.info?.directory,
                            pathSemantics: sessionPorts.directoryCatalog?.state
                              .catalog?.paths,
                          },
                        });
                      }}
                    />
                  );
                }
                return (
                  <ActivityGroup
                    admitted
                    group={group()}
                    onOpenChild={props.onOpenChild}
                    prefs={props.prefs}
                    meta={meta}
                    spineActive={activityGroupUsesSpine(
                      group(),
                      stops().length,
                    )}
                    spine={() => (
                      <Show
                        when={turnPathCollapse().compactedIntervals.has(key)}
                        fallback={intervalRows(() => links().connectAbove)}
                      >
                        <TurnPathStepFold
                          owner={group().key}
                          stops={stops()}
                          connectAbove={links().connectAbove}
                          connectBelow={links().connectBelow}
                        >
                          {() => intervalRows(() => true)}
                        </TurnPathStepFold>
                      </Show>
                    )}
                    breakouts={() => (
                      <RecordList
                        items={group().breakouts ?? []}
                        key={(id) => id}
                        scope={group().key}
                        control={(control) =>
                          recordWindow(group().key, control)}
                        revision={(id) =>
                          projection().repliesByID[id]?.revision ?? 0}
                        outgoing={group().direction === "outgoing"}
                        render={(id) => one(id())}
                      />
                    )}
                    body={() => renderRecords(group, one, visible)}
                  />
                );
              }}
            />
          )}
        </Show>
      }
    >
      <RevertGroup
        group={recordGroups().groups[key]}
        state={rollbackState()}
        owner={props.rollback}
        history={props.branchHistory}
        prefs={props.prefs}
        target={props.info && props.sidecarId
          ? {
            sidecarId: props.sidecarId,
            sessionID: props.info.id,
            directory: props.info.directory,
            title: props.info.title,
          }
          : undefined}
        warning={props.branchHistory?.preservationWarning()}
        recoverCopy={rollbackPresentation().recordRecovery}
        onSaveCopy={props.branchHistory && (() =>
          props.branchHistory!.retryCopy().catch(() => {
            // Branch history publishes the outcome for placement.
          }))}
        onOpenCopy={props.branchHistory && rollbackState().record
          ? () => {
            const branch = props.branchHistory!.state.branches.find((branch) =>
              savedBranchMatches(branch, rollbackState().record!)
            );
            if (branch) props.branchHistory!.open(branch.id);
          }
          : undefined}
        onOpenChild={props.onOpenChild}
      />
    </Show>
  );
  function renderDisplayRow(
    key: string,
    renderReply: (key: string) => Element,
  ) {
    function renderRow(rowKey: string) {
      return renderGroup(rowKey, renderReply);
    }
    return (
      <Show when={turnPathCollapse().folds.get(key)} fallback={renderRow(key)}>
        {(fold) => {
          onCleanup(pinRows([key]));
          const links = createMemo(() =>
            rowConnections(key), {
            equals: equalTurnPathConnections,
          });
          return (
            <TurnPathFold
              fold={fold()}
              messageIDs={silentTurnFoldRowKeys(fold()).flatMap(rowMessageIDs)}
              connectAbove={links().connectAbove}
              connectBelow={links().connectBelow}
              showCost={props.prefs.showCost}
              renderRow={renderRow}
            />
          );
        }}
      </Show>
    );
  }
  // The transcript may have no rows before the owner can prove it is empty.
  const noRows = createMemo(() => !renderableRowCount());
  const destination = () => sessionPorts?.composerTarget?.();
  const busyReading = () =>
    transcriptAriaBusy({
      loading: props.loading,
      paging: props.paging,
      continuity: props.continuity,
      transcript: props.transcript,
    });
  const permissionRecovery = createMemo(() =>
    sessionPorts.permissionRecovery?.()
  );
  const queuedInboxCount = () =>
    showingLive() && props.connected &&
      !props.entry?.deleted &&
      props.transcript?.state.view !== "deleted" &&
      cut().ownExecution.state === "settled" && !props.revert &&
      !props.info?.parentID
      ? projection().queuedInboxIDs.size
      : 0;
  const noticed = () =>
    !!failures().composerRecord ||
    !!permissionRecovery() ||
    !!props.draftRecoveries?.length ||
    rollbackPresentation().noticeRecovery ||
    !!props.branchHistory?.state.choice ||
    !!rollbackPresentation().branchFeedback ||
    queuedInboxCount() > 0;
  // The slot's identity is its mounted lifetime, not each feedback publication.
  const notice = (takeover = false) => (
    <ComposerNotice>
      <Show when={permissionRecovery()}>
        {(feedback) => <FeedbackStatus feedback={feedback()} />}
      </Show>
      <Show when={props.branchHistory}>
        {(owner) => (
          <>
            <SavedBranchNotice
              owner={owner()}
              feedback={rollbackPresentation().branchFeedback}
              recoveryVisible={rollbackPresentation().noticeRecovery}
              statusVisible={false}
            />
          </>
        )}
      </Show>
      <Show
        when={takeover
          ? failures().takeoverFeedback
          : failures().composerRecord}
      >
        {(value) => (
          <OperationFeedback
            feedback={value()}
            onReveal={(messageID) =>
              void reveal({ messageID }).catch((cause) => revealFailure(cause))}
            control={(control) => noticeControl = control}
          />
        )}
      </Show>
      <For each={props.draftRecoveries}>
        {(recovery) => (
          <DraftRecoveryNotice
            recovery={recovery}
            destination={props.draftRecoveryDestination}
          />
        )}
      </For>
      <Show when={queuedInboxCount() > 0}>
        <QueuedPromptNotice
          count={queuedInboxCount()}
          resuming={!!props.resumingQueue}
          target={failureTarget()}
        />
      </Show>
    </ComposerNotice>
  );
  const composerNotice = () => notice();
  const takeoverNotice = () => notice(true);
  const older = ownedAction("session.page", () => props.onOlder());
  const retry = () => props.presentation.retry();
  let list!: HTMLDivElement,
    flow!: HTMLDivElement,
    inlineTail: HTMLDivElement | undefined;
  let following: ReturnType<typeof followViewport> | undefined;
  const [geometry, setGeometry] = createSignal<ViewportSnapshot>();
  const commandPorts = useCommandPorts(), hints = commandHints(commandPorts);
  const latest = ownedCommand(commandPorts, {
    id: "transcript.latest",
    name: "latest",
    title: "Jump to latest",
    category: "Transcript",
    scope: "session",
    enabled: () =>
      showingLive() && !!following && (!!count() || !!inlineTakeovers().length),
    run: () =>
      following!.latest((signal) =>
        props.transcript?.latest(signal) ?? Promise.resolve()
      ),
  });
  const jumpToLatest = () => {
    void latest().catch(revealFailure);
  };
  const publishHistory = () =>
    following?.history({
      appendRevision: props.transcript?.state.appendRevision ??
        fallback().appendRevision,
      first: projection().messageIDs[0],
      last: projection().messageIDs.at(-1),
      exhausted: props.exhausted,
    });
  createEffect(() => ({
    appendRevision: props.transcript?.state.appendRevision ??
      fallback().appendRevision,
    first: projection().messageIDs[0],
    last: projection().messageIDs.at(-1),
    exhausted: props.exhausted,
  }), () => publishHistory());
  const [virtualWindow, setVirtualWindow] = createSignal<VirtualListControl>();
  let focusHome: HTMLElement | undefined;
  let source: ReturnType<typeof sourceViewport> | undefined;
  let revealedBoundary: string | undefined;
  const revealBoundary = createMemo(() => {
    const state = rollbackState();
    return state.phase === "confirming" ? undefined : revertFlowBoundary(state);
  });
  const revealKey = createMemo(() =>
    stagedRevertRevealKey(rollbackState(), (key) => displayKeys().includes(key))
  );
  createEffect(() => ({
    boundary: revealBoundary(),
    targetKey: revealKey(),
    control: virtualWindow(),
  }), ({ boundary, targetKey, control }) => {
    if (!boundary) revealedBoundary = undefined;
    if (!targetKey || !control || targetKey === revealedBoundary) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    const isCurrent = () => active && revealKey() === targetKey;
    onSettled(() => {
      if (!isCurrent()) return;
      revealedBoundary = targetKey;
      void control.reveal(targetKey, {
        align: "nearest",
        intent: "user",
      })
        .catch((cause) => {
          if (!isCurrent() || isCancellation(cause)) return;
          report(cause, {
            actionLabel: "Revealing the staged revert",
            target: failureTarget(),
            reason: "The reverted messages could not be brought into view.",
            recovery:
              "Use Jump to latest to see the revert and its Restore action.",
          });
        });
    });
  });
  const regions = new Map<HTMLElement, { id: string; release?: () => void }>();
  const attachSource = (element: HTMLElement, id: string) => {
    const region = { id, release: source?.attach(element, id) };
    regions.set(element, region);
    return () => {
      regions.delete(element);
      region.release?.();
    };
  };
  const { commands } = commandPorts;
  function workTarget(turn: string, run?: string) {
    const sessionID = sessionPorts.sessionID() || props.info?.id;
    return props.sidecarId && sessionID
      ? workOpenTarget(
        { sidecarId: props.sidecarId, sessionID },
        turn,
        run,
      )
      : undefined;
  }
  function replyWork(turn: string) {
    const target = workTarget(turn);
    return target && props.work?.runs(target, turn);
  }
  function replySliceWork(
    turn: string,
    segments: import("@otk/client").TranscriptReply["segments"],
    isTailSlice?: boolean,
  ) {
    const target = workTarget(turn);
    return target &&
      props.work?.sliceRuns?.(target, turn, segments, isTailSlice);
  }
  const controls = new Map<string, MessageControl>();
  function bindMessageControls(
    ids: readonly string[],
    control: MessageControl,
  ) {
    for (const id of ids) controls.set(id, control);
    return function releaseMessageControls() {
      for (const id of ids) {
        if (controls.get(id) === control) controls.delete(id);
      }
    };
  }
  const reveal = ownedCommand(useCommandPorts(), {
    id: "transcript.reveal",
    title: "Reveal message",
    category: "Transcript",
    arguments: {
      type: "object",
      properties: {
        messageID: { type: "string" },
        partID: { type: "string", optional: true },
        replyOnly: { type: "boolean", optional: true },
      },
    },
    enabled: (_ctx, target?: { messageID: string }) =>
      showingLive() && !!target?.messageID &&
      (!!projection().messagesByID[target.messageID] || !!props.transcript),
    run: async (
      _ctx,
      target: { messageID: string; partID?: string; replyOnly?: boolean },
    ) => {
      await props.transcript?.ensure(target.messageID, revealLifetime.signal);
      const message = projection().messagesByID[target.messageID];
      if (!message) {
        throw new RequestFailure({
          code: "message.missing",
          retry: "none",
          diagnosticID: randomID(),
        });
      }
      const reply = props.transcript?.projection.entry(message.id) ??
        projection().repliesByID[replyKey(message)];
      const key = reply?.key ?? replyKey(message);
      const recordOwner = recordGroups().owners[key];
      const interval = recordGroups().groups[recordOwner];
      const completionOf = interval?.completionOf &&
          footerCompletion(interval.completionOf)?.key === recordOwner
        ? interval.completionOf
        : undefined;
      const folded = turnPathCollapse().members.get(
        completionOf ?? recordOwner ?? key,
      );
      const leadingOwner = turnPathCollapse().leadingOwners.get(
        completionOf ?? recordOwner ?? key,
      );
      const displayOwner = turnPathRevealOwner(
        turnPathCollapse(),
        completionOf ?? recordOwner ?? key,
      );
      if (leadingOwner) {
        interaction.disclosures.reveal("turnPathTurn", [
          interaction.identify(`${leadingOwner}:before`),
        ]);
      }
      if (folded) {
        interaction.disclosures.reveal("turnPathFold", [
          interaction.identify(folded.fold.key),
        ]);
        interaction.disclosures.reveal("turnPathTurn", [
          interaction.identify(folded.turn.key),
        ]);
      }
      const runs = target.replyOnly ? undefined : replyWork(key);
      const run = target.partID
        ? runs?.runOf(target.partID)
        : message.parts.map((part) => runs?.runOf(part.id)).find(Boolean);
      if (run && reply) {
        await virtualWindow()?.reveal(displayOwner, {
          align: "nearest",
          intent: "user",
        });
        await controls.get(reply.message.id)?.revealFooter();
        const open = workTarget(key, run);
        if (open) await commands.run("work.show", open);
        return;
      }
      let intervalStop: string | undefined;
      if (interval && !completionOf) {
        projectIntervalStops(
          interval,
          projection().repliesByID,
          (member, stop) => {
            if (member === key) intervalStop = stop;
          },
          cut().ownExecution.active,
        );
        if (
          intervalStop && turnPathCollapse().compactedIntervals.has(recordOwner)
        ) {
          interaction.disclosures.reveal("turnPathTurn", [
            interaction.identify(interval.key),
          ]);
        }
      }
      const ancestors = intervalStop ? [] : recordGroups().parents[key] ?? [];
      const part = message.parts[0];
      if (recordOwner && part?.kind === "external" && part.activity?.fold) {
        recordKindDisclosure(interaction, recordOwner, part.activity.category)
          .set(true);
      }
      interaction.reveal(ancestors);
      const focus = () => {
        if (intervalStop && intervalControls.get(recordOwner)?.(intervalStop)) {
          return;
        }
        const boundary = boundaryControls.get(recordOwner ?? key);
        if (boundary) return boundary();
        const control = controls.get(target.messageID) ??
          controls.get(reply?.message.id ?? target.messageID);
        if (!control) {
          throw new RequestFailure({
            code: "message.missing",
            retry: "none",
            diagnosticID: randomID(),
          });
        }
        control.reveal();
        if (folded || leadingOwner) {
          document.activeElement?.scrollIntoView({ block: "nearest" });
        }
      };
      await virtualWindow()?.reveal(
        displayOwner,
        {
          align: "center",
          intent: "user",
          focus: ancestors.length ? undefined : focus,
        },
      );
      if (completionOf) {
        const replyID = projection().repliesByID[completionOf]?.message.id;
        if (replyID) await controls.get(replyID)?.revealFooter();
      }
      for (let n = 0; n < ancestors.length; n++) {
        const control = recordWindows.get(ancestors[n]);
        if (!control) {
          throw new RequestFailure({
            code: "message.missing",
            retry: "none",
            diagnosticID: randomID(),
          });
        }
        await control.reveal(
          ancestors[n + 1] ?? recordGroups().leaves[key] ?? key,
          {
            align: "center",
            intent: "user",
            focus: n === ancestors.length - 1 ? focus : undefined,
          },
        );
      }
    },
  });
  let releaseHighlighting: (() => void) | undefined;
  createEffect(() => cut().ownExecution.active, (busy) => {
    if (busy) releaseHighlighting ||= highlightingScope();
    else {
      releaseHighlighting?.();
      releaseHighlighting = undefined;
    }
  });
  onCleanup(() => releaseHighlighting?.());
  const transcriptWindow = "Transcript messages";
  const samplePaint = (): TranscriptPaintWitness | null | undefined => {
    const metrics = following?.paintMetrics();
    if (!list?.isConnected || !metrics?.clientHeight) return null;
    const sessionID = props.info?.id;
    if (!sessionID) return null;
    const temperature = props.transcript?.state.temperature ?? "screen";
    const paint = temperature === "screen"
      ? virtualWindow()?.paint?.()
      : undefined;
    if (
      !transcriptPaintFailed({
        renderableRowCount: renderableRowCount(),
        loading: props.loading,
        paging: props.paging,
        settled: true,
        intersects: !!paint?.intersects ||
          !!inlineTail?.isConnected && intersectsViewport(
              inlineTail.getBoundingClientRect(),
              list.getBoundingClientRect(),
            ),
      })
    ) return;
    return {
      sessionID,
      temperature,
      messageCount: count(),
      groupedKeysCount: renderableRowCount(),
      virtualRange: paint?.virtualRange ?? null,
      ...metrics,
    };
  };
  function resyncTranscriptPaint() {
    interaction.anchor(null);
    interaction.resetMeasurements();
    following?.follow();
    setPaintAttempt((attempt) => attempt + 1);
  }
  const showMessages = () => {
    resyncTranscriptPaint();
    setPaintFailure(undefined);
    list?.focus({ preventScroll: true });
  };
  const mountViewport = () => {
    // The branch owner chooses a single viewport. The live geometry and its
    // diagnostics only exist while that viewport owns the transcript slot.
    let settledCursor = props.transcript?.state.olderCursor;
    let observedSessionID: string | undefined;
    let lastAutoResyncKey: string | undefined;
    function resetAutoResync() {
      lastAutoResyncKey = undefined;
    }
    function handleBlankPaint(witness: TranscriptPaintWitness) {
      const key = JSON.stringify([witness.sessionID, witness.groupedKeysCount]);
      if (shouldAutoResyncPaintDrift(key, lastAutoResyncKey)) {
        lastAutoResyncKey = key;
        resyncTranscriptPaint();
        return;
      }
      setPaintFailure(witness);
    }
    createEffect(() => {
      const snapshot = geometry(), transcript = props.transcript;
      const state = transcript?.state;
      return {
        transcript,
        snapshot,
        olderCursor: state?.olderCursor,
        exhausted: state?.exhausted,
        ready: state?.continuity === "ready" && !state.loading && !state.paging,
      };
    }, ({ transcript, snapshot, olderCursor, exhausted, ready }) => {
      if (exhausted) settledCursor = olderCursor;
      if (!ready || exhausted) {
        transcript?.prefetchOlder?.(undefined);
        return;
      }
      if (!snapshot?.revision) return;
      if (olderCursor === settledCursor) {
        transcript?.prefetchOlder?.(snapshot);
        return;
      }
      // The cursor advances with the page; sample only after layout has
      // compensated for the prepend, including pages hidden inside a fold.
      const frame = requestAnimationFrame(() => {
        settledCursor = olderCursor;
        const fresh = following?.snapshot();
        if (fresh?.revision) transcript?.prefetchOlder?.(fresh);
      });
      return () => cancelAnimationFrame(frame);
    });
    createEffect(() => ({
      sessionID: props.info?.id,
      keys: renderableRows().keys,
      revision: recordGroups().revision,
      paint: paintRevision(),
      attempt: paintAttempt(),
      geometry: geometry()?.revision,
      temperature: props.transcript?.state.temperature,
      ready: !props.loading && !props.paging,
      failed: !!paintFailure(),
    }), ({ sessionID, keys, ready, failed }) => {
      if (sessionID !== observedSessionID) {
        observedSessionID = sessionID;
        resetAutoResync();
      }
      if (!keys.length || !ready || failed) return;
      return observeTranscriptPaint(
        samplePaint,
        handleBlankPaint,
        requestAnimationFrame,
        cancelAnimationFrame,
        resetAutoResync,
      );
    });
    const reportPaint = createTranscriptPaintReporter();
    createEffect(
      () => ({ witness: paintFailure(), report: props.onPaintFailure }),
      ({ witness, report }) => reportPaint(witness, report),
    );
    onCleanup(() => {
      setPaintFailure(undefined);
      setGeometry(undefined);
    });
    onSettled(() => {
      const storedAnchor = props.transcript?.interaction.anchor();
      const anchor = storedAnchor && {
        ...storedAnchor,
        key: turnPathRevealOwner(turnPathCollapse(), storedAnchor.key),
      };
      const retained = anchor && !gapKey(anchor.key) &&
        displayKeys().includes(anchor.key) &&
        (!anchor.messageID || hasRecord(anchor.messageID));
      following = followViewport(
        list,
        flow,
        undefined,
        () => props.transcript?.state.insertion,
        () => {
          if (!count() && !inlineTakeovers().length) return false;
          jumpToLatest();
          return true;
        },
        props.transcript && props.presence !== "empty"
          ? {
            source: retained
              ? { id: windowPath(transcriptWindow), anchor }
              : undefined,
          }
          : undefined,
      );
      // The user's own Send follows the conversation, whatever its kind.
      const sends = () => sessionPorts?.ledger?.follow ?? 0;
      let sendRevision = sends();
      const onSend = () => {
        const next = sends();
        if (next === sendRevision) return;
        sendRevision = next;
        props.transcript?.interaction.anchor(null);
        following?.acceptedSend();
      };
      const releaseSends = sessionPorts?.ledger?.subscribe(onSend);
      publishHistory();
      setGeometry(following.snapshot());
      const transcript = props.transcript;
      const releaseGeometry = following.subscribeSnapshot(setGeometry);
      source = sourceViewport(
        list,
        () => projection().messageIDs,
        (range) => props.transcript?.viewport(range),
      );
      for (const [element, region] of regions) {
        region.release = source.attach(element, region.id);
      }
      return () => {
        releaseGeometry();
        transcript?.prefetchOlder?.(undefined);
        releaseSends?.();
        following?.dispose();
        source?.dispose();
        source = undefined;
        regions.clear();
        following = undefined;
      };
    });
  };
  return (
    <HighlightProvider lease={highlightLease()}>
      <TranscriptContext
        interaction={interaction}
        nativeSource={props.transcript?.nativeSource}
        toolDetail={props.transcript?.toolDetail}
        visibility={attachSource}
        focusHome={() => focusHome?.focus({ preventScroll: true })}
      >
        <PathProvider
          paths={sessionPorts?.directoryCatalog?.state.catalog?.paths}
        >
          <section
            class={["otk-session-view", {
              "is-empty": blank(),
            }]}
            tabindex={-1}
            ref={(element) => focusHome = element}
            aria-label={props.isDraft ? "New session" : "Session"}
            aria-busy={busyReading() ? "true" : "false"}
          >
            {props.displayMenu}
            <div class="otk-session-content">
              <div
                class={["otk-transcript-stage", {
                  "has-bounded-viewport": !!props.transcript,
                }]}
                data-inline-confirmation={rollbackPresentation()
                    .confirmationMessageID
                  ? ""
                  : undefined}
              >
                <div class={["otk-transcript-viewport", POPOVER_BLOCK_START]}>
                  <Show
                    when={showingLive()}
                    fallback={
                      <SavedBranches
                        owner={props.branchHistory!}
                        prefs={props.prefs}
                        onOpenChild={props.onOpenChild}
                      />
                    }
                  >
                    {function liveViewport(_live) {
                      mountViewport();
                      return (
                        <>
                          <ScrollRegion
                            role="region"
                            aria-label="Transcript"
                            tabindex={0}
                            aria-busy={busyReading() ? "true" : "false"}
                            class={[
                              "otk-messages",
                              {
                                "is-empty": noRows() &&
                                  !inlineTakeovers().length,
                              },
                            ]}
                            scrollbar={props.prefs.scrollbar ? "otk" : "hidden"}
                            ref={[
                              (element) => {
                                list = element;
                              },
                              contextTarget(() => ({
                                kind: "session",
                                area: true,
                                data: props.info && {
                                  sidecarId: props.sidecarId,
                                  sessionID: props.info.id,
                                  directory: props.info.directory,
                                  title: props.info.title,
                                },
                              })),
                            ]}
                          >
                            <Show when={failures().emptyPage}>
                              {(feedback) => (
                                <PaneState
                                  feedback={feedback()}
                                />
                              )}
                            </Show>
                            <Show when={props.initialLoad}>
                              {(readout) => (
                                <PaneState>
                                  <PaneHero
                                    context={metaList([
                                      props.projectLabel,
                                      destination()?.task,
                                    ])}
                                    title={destination()?.session ??
                                      props.info?.title ?? props.label}
                                    signal="loading"
                                    readout={readout()}
                                  />
                                </PaneState>
                              )}
                            </Show>
                            <div
                              class="otk-message-flow"
                              data-message-count={count()}
                              data-renderable-row-count={renderableRowCount()}
                              ref={(element) => {
                                flow = element;
                              }}
                            >
                              <Show
                                when={!paintFailure() &&
                                  renderableRows().showOlder}
                              >
                                <button
                                  {...tooltip(
                                    "Earlier messages - load the previous page of this conversation.",
                                  )}
                                  type="button"
                                  class="otk-load-older"
                                  onClick={() => void older()}
                                >
                                  Load older messages
                                </button>
                              </Show>
                              <Show when={failures().earlierPage}>
                                {(feedback) => (
                                  <PaneState feedback={feedback()} />
                                )}
                              </Show>
                              <SessionError
                                record={failures().sessionRecord}
                                onReveal={(messageID) =>
                                  void reveal({ messageID }).catch((cause) =>
                                    revealFailure(cause)
                                  )}
                              />
                              <Show when={paintFailure()}>
                                <PaneState placement="flow">
                                  <p role="alert">Messages couldn't be shown</p>
                                  <div>
                                    <ActionButton
                                      action={{
                                        availability: () => ({
                                          available: true,
                                        }),
                                        subscribe: () => () => {},
                                        run: () => {
                                          showMessages();
                                          return Promise.resolve({
                                            kind: "shown",
                                          });
                                        },
                                      }}
                                    >
                                      Show messages
                                    </ActionButton>
                                  </div>
                                </PaneState>
                              </Show>
                              <Show
                                when={!paintFailure() && (!props.transcript ||
                                  props.transcript.state.temperature ===
                                    "screen")}
                              >
                                {(_screen) => {
                                  return (
                                    <VirtualList
                                      keys={displayKeys()}
                                      anchorable={(key) => !gapKey(key)}
                                      remapAnchor={(key) =>
                                        turnPathRevealOwner(
                                          turnPathCollapse(),
                                          key,
                                        )}
                                      openingReady={transcriptOpeningReady({
                                        loading: props.loading,
                                        continuity: props.continuity,
                                        retainedPreview: props.transcript?.state
                                          .retainedPreview,
                                        syncState: props.transcript?.state
                                          .syncState,
                                        messageIDs: projection().messageIDs,
                                        held: (id) => {
                                          const send = props.transcript
                                            ?.projection.entry(id)?.send;
                                          return !!send &&
                                            send.phase !== "committed";
                                        },
                                      })}
                                      livePrompt={(key) => {
                                        const message = projection()
                                          .repliesByID[key]
                                          ?.message;
                                        return !!message &&
                                          isRealPrompt(message);
                                      }}
                                      measurementKey={(key) =>
                                        transcriptRowMeasurementKey({
                                          key,
                                          isGap: gapKey(key),
                                          recordRevision:
                                            recordGroups().revisions[key] ?? 0,
                                          completionRevision:
                                            footerCompletion(key)?.revision ??
                                              0,
                                          collapse: turnPathCollapse(),
                                        })}
                                      label={transcriptWindow}
                                      viewport={() => list}
                                      samples={[{
                                        role: "reply",
                                        class: "otk-window-reply-estimate",
                                      }]}
                                      role={() => "reply"}
                                      overscan={0}
                                      retainExcluded={false}
                                      measurements={props.transcript
                                        ?.interaction
                                        .measurements}
                                      control={(control) => {
                                        setVirtualWindow(control);
                                        onCleanup(() => {
                                          setVirtualWindow((current) =>
                                            current === control
                                              ? undefined
                                              : current
                                          );
                                        });
                                      }}
                                      onPaintChange={() =>
                                        setPaintRevision((rev) => rev + 1)}
                                      onPosition={(position) => {
                                        if (!following) return;
                                        if (following.following()) {
                                          props.transcript?.interaction.anchor(
                                            null,
                                          );
                                          return;
                                        }
                                        if (position.anchor) {
                                          props.transcript?.interaction.anchor(
                                            resolveTranscriptAnchor(
                                              position.anchor,
                                              turnPathCollapse().folds.get(
                                                position.anchor.key,
                                              ),
                                              rowMessageIDs,
                                            ),
                                          );
                                        }
                                      }}
                                      onPins={pinRows}
                                      render={(key) =>
                                        renderDisplayRow(
                                          key,
                                          function renderReply(key): Element {
                                            return (
                                              <Show
                                                when={projection()
                                                  .repliesByID[key]}
                                              >
                                                {(reply) => {
                                                  const message = () =>
                                                    reply().message;
                                                  const questionTurns =
                                                    createMemo(
                                                      function questionReply() {
                                                        return projectQuestionTranscript(
                                                          reply(),
                                                          props.transcript
                                                            ?.state
                                                            .questionTurns,
                                                          projection()
                                                            .messagesByID,
                                                        );
                                                      },
                                                    );
                                                  const turnID = () =>
                                                    message().role ===
                                                        "assistant"
                                                      ? (message() as import("@otk/protocol").AssistantMessage)
                                                        .replyTo ?? message().id
                                                      : message().id;
                                                  const target = () => ({
                                                    sidecarId: props.sidecarId!,
                                                    sessionID:
                                                      message().sessionID,
                                                    turnID: turnID(),
                                                  });
                                                  const work = () => {
                                                    const runs = replyWork(key);
                                                    const target = workTarget(
                                                      key,
                                                    );
                                                    return runs && target
                                                      ? {
                                                        runs,
                                                        shown:
                                                          props.work?.shows(
                                                            target,
                                                            key,
                                                          ) ?? false,
                                                        action: (
                                                          run?: string,
                                                        ) =>
                                                          workOpenAction(
                                                            commands,
                                                            workOpenTarget(
                                                              target,
                                                              key,
                                                              run,
                                                            ),
                                                            () => following
                                                              ?.readRevealedWork(),
                                                          ),
                                                        onFeedback: (
                                                          outcome: {
                                                            feedback:
                                                              import("@otk/client").Feedback;
                                                          },
                                                        ) =>
                                                          revealFailure(
                                                            outcome.feedback,
                                                          ),
                                                      }
                                                      : undefined;
                                                  };
                                                  function openRunWork() {
                                                    const port = work();
                                                    if (port) {
                                                      reportAction(
                                                        port.action(),
                                                        port.onFeedback,
                                                      )();
                                                    }
                                                  }
                                                  const isTailRun = () =>
                                                    reply().isTailRun !== false;
                                                  // These controls address the native reply, not a visual subturn.
                                                  const replyFooter = {
                                                    get work() {
                                                      return work();
                                                    },
                                                    get runStatus() {
                                                      return isTailRun()
                                                        ? reply().runStatus
                                                        : undefined;
                                                    },
                                                    get openRunWork() {
                                                      return work()
                                                        ? openRunWork
                                                        : undefined;
                                                    },
                                                    get usage() {
                                                      return isTailRun()
                                                        ? props.usageOwner
                                                          ?.priced(
                                                            target(),
                                                            props.catalog,
                                                          )
                                                        : undefined;
                                                    },
                                                    get summary() {
                                                      return isTailRun()
                                                        ? sessionResult(
                                                          props.entry,
                                                          message(),
                                                        )
                                                        : undefined;
                                                    },
                                                    get openUsage() {
                                                      return isTailRun() &&
                                                          props.openUsage
                                                        ? () =>
                                                          props.openUsage!(
                                                            turnID(),
                                                          )
                                                        : undefined;
                                                    },
                                                    usageError: () =>
                                                      isTailRun()
                                                        ? props.usageError?.(
                                                          turnID(),
                                                        )
                                                        : undefined,
                                                  };
                                                  const links = createMemo(
                                                    () => rowConnections(key),
                                                    {
                                                      equals:
                                                        equalTurnPathConnections,
                                                    },
                                                  );
                                                  return (
                                                    <>
                                                      <Show
                                                        when={questionTurns()
                                                          .length >
                                                          0}
                                                        fallback={
                                                          <Message
                                                            turnActivity={projectTurnActivity(
                                                              cut(),
                                                              {
                                                                isActiveTurn:
                                                                  reply()
                                                                      .key ===
                                                                    liveReplyKey() ||
                                                                  progressRecord() ===
                                                                    message()
                                                                      .id,
                                                                isTailSlice:
                                                                  isTailRun(),
                                                                messageTerminal:
                                                                  message()
                                                                      .role !==
                                                                    "assistant" ||
                                                                  isAssistantTerminal(
                                                                    message(),
                                                                  ),
                                                                hasActiveRecord:
                                                                  progressRecord() ===
                                                                    message()
                                                                      .id,
                                                              },
                                                            )}
                                                            sidecarId={props
                                                              .sidecarId}
                                                            sessionTitle={props
                                                              .entry
                                                              ?.title ??
                                                              props.info?.title}
                                                            ownerID={reply()
                                                              .key}
                                                            segments={reply()
                                                              .segments}
                                                            message={message()}
                                                            {...replyFooter}
                                                            send={reply().send}
                                                            prompt={sessionPorts
                                                              ?.ledger}
                                                            sourceTime={(id) =>
                                                              projection()
                                                                .messagesByID[
                                                                  id
                                                                ]
                                                                ?.time.created}
                                                            sourceOutcomeTime={(
                                                              id,
                                                            ) => {
                                                              const source =
                                                                projection()
                                                                  .messagesByID[
                                                                    id
                                                                  ];
                                                              return source
                                                                  ?.role !==
                                                                  "user"
                                                                ? source
                                                                  ?.outcomeTime
                                                                : undefined;
                                                            }}
                                                            lastID={reply()
                                                              .lastID}
                                                            isTailRun={isTailRun()}
                                                            pending={reply()
                                                              .pending}
                                                            settledSteps={turnPathCollapse()
                                                              .settledReplies
                                                              .has(reply().key)}
                                                            inSilentFold={turnPathCollapse()
                                                              .members.has(
                                                                key,
                                                              ) ||
                                                              turnPathCollapse()
                                                                .leadingOwners
                                                                .has(key)}
                                                            leadingStops={turnPathCollapse()
                                                              .leadingWork.get(
                                                                key,
                                                              )?.stops}
                                                            renderLeadingRows={() => (
                                                              <For
                                                                each={turnPathCollapse()
                                                                  .leadingWork
                                                                  .get(key)
                                                                  ?.rowKeys ??
                                                                  []}
                                                              >
                                                                {(rowKey) =>
                                                                  renderGroup(
                                                                    rowKey,
                                                                    renderReply,
                                                                  )}
                                                              </For>
                                                            )}
                                                            completion={isTailRun()
                                                              ? completionPort(
                                                                key,
                                                                renderReply,
                                                              )
                                                              : undefined}
                                                            recovery={recovery(
                                                              reply(),
                                                            )}
                                                            onRetryRecovery={() =>
                                                              void retry()}
                                                            copySource={props
                                                                .transcript
                                                              ? (id, text) =>
                                                                props
                                                                  .transcript!
                                                                  .prepareSource?.(
                                                                    id,
                                                                    text,
                                                                  )
                                                              : undefined}
                                                            activeRecord={progressRecord() ===
                                                              message().id}
                                                            connectAbove={links()
                                                              .connectAbove}
                                                            connectBelow={links()
                                                              .connectBelow}
                                                            residentCopySource={props
                                                                .transcript
                                                                ?.residentSource
                                                              ? (id, text) =>
                                                                props
                                                                  .transcript!
                                                                  .residentSource!(
                                                                    id,
                                                                    text,
                                                                  )
                                                              : undefined}
                                                            copyIncomplete={!!props
                                                              .transcript &&
                                                              replySourceIncomplete(
                                                                props
                                                                  .transcript,
                                                                reply(),
                                                                props.exhausted,
                                                              )}
                                                            prefs={props.prefs}
                                                            directory={props
                                                              .info
                                                              ?.directory}
                                                            permissions={props
                                                              .permissions}
                                                            onOpenChild={props
                                                              .onOpenChild}
                                                            queued={projection()
                                                              .queuedIDs
                                                              .has(
                                                                message().id,
                                                              )}
                                                            sessionIdle={cut()
                                                              .ownExecution
                                                              .state ===
                                                              "settled"}
                                                            control={(
                                                              control,
                                                            ) =>
                                                              bindMessageControls(
                                                                [
                                                                  message().id,
                                                                ],
                                                                control,
                                                              )}
                                                          />
                                                        }
                                                      >
                                                        <QuestionTurnMessages
                                                          activityCut={cut()}
                                                          isActiveTurn={reply()
                                                            .key ===
                                                            liveReplyKey()}
                                                          turns={questionTurns()}
                                                          isTailRun={isTailRun()}
                                                          fullSegments={reply()
                                                            .segments}
                                                          sliceWork={(
                                                            turn,
                                                            isTailSlice,
                                                          ) =>
                                                            replySliceWork(
                                                              key,
                                                              turn.segments,
                                                              isTailSlice,
                                                            )}
                                                          connectAbove={links()
                                                            .connectAbove}
                                                          connectBelow={links()
                                                            .connectBelow}
                                                          settledSteps={turnPathCollapse()
                                                            .settledReplies
                                                            .has(reply().key)}
                                                          inSilentFold={turnPathCollapse()
                                                            .members.has(key) ||
                                                            turnPathCollapse()
                                                              .leadingOwners
                                                              .has(key)}
                                                          completion={isTailRun()
                                                            ? completionPort(
                                                              key,
                                                              renderReply,
                                                            )
                                                            : undefined}
                                                          leadingOwner={reply()
                                                            .key}
                                                          leadingStops={turnPathCollapse()
                                                            .leadingWork.get(
                                                              key,
                                                            )
                                                            ?.stops}
                                                          renderLeadingRows={() => (
                                                            <For
                                                              each={turnPathCollapse()
                                                                .leadingWork
                                                                .get(key)
                                                                ?.rowKeys ?? []}
                                                            >
                                                              {(rowKey) =>
                                                                renderGroup(
                                                                  rowKey,
                                                                  renderReply,
                                                                )}
                                                            </For>
                                                          )}
                                                          replyFooter={replyFooter}
                                                          bindControl={bindMessageControls}
                                                          messageProps={{
                                                            sidecarId:
                                                              props.sidecarId,
                                                            sessionTitle:
                                                              props.entry
                                                                ?.title ??
                                                                props.info
                                                                  ?.title,
                                                            prefs: props.prefs,
                                                            directory: props
                                                              .info
                                                              ?.directory,
                                                            permissions:
                                                              props.permissions,
                                                            onOpenChild:
                                                              props.onOpenChild,
                                                          }}
                                                        />
                                                      </Show>
                                                      <Show
                                                        when={props.rollback &&
                                                          rollbackPresentation()
                                                              .confirmationMessageID ===
                                                            message().id}
                                                      >
                                                        <RevertConfirmation
                                                          owner={props
                                                            .rollback!}
                                                        />
                                                      </Show>
                                                    </>
                                                  );
                                                }}
                                              </Show>
                                            );
                                          },
                                        )}
                                    />
                                  );
                                }}
                              </Show>
                              <Show
                                when={!paintFailure() &&
                                  tailNewer() === "loading"}
                              >
                                <div
                                  class="otk-transcript-tail-loading"
                                  role="status"
                                  aria-live="polite"
                                >
                                  <ProgressStatus text="Loading newer messages..." />
                                </div>
                              </Show>
                              <Show
                                when={!paintFailure() &&
                                  tailNewer() === "failed"}
                              >
                                <TranscriptGap
                                  intrinsic
                                  gap={() => ({
                                    state: "failed" as const,
                                    retry: () => {
                                      const current = props.transcript?.state
                                        .newerMessages;
                                      return current?.kind === "failed"
                                        ? current.retry()
                                        : retry();
                                    },
                                  })}
                                  labels={{
                                    failed: "Newer messages didn't load",
                                  }}
                                  retryTitle="Retry loading newer messages"
                                  onLoad={() => void retry()}
                                />
                              </Show>
                              <Show when={inlineTakeovers().length}>
                                <div ref={(element) => inlineTail = element}>
                                  <InlineTakeovers items={inlineTakeovers()} />
                                </div>
                              </Show>
                            </div>
                          </ScrollRegion>
                          <JumpToLatest
                            visible={!!geometry() &&
                              (geometry()!.newMessages ||
                                geometry()!.distanceFromBottom >
                                  geometry()!.viewportHeight)}
                            newMessages={geometry()?.newMessages}
                            title={hints.title(
                              "transcript.latest",
                              "Jump to latest",
                            )}
                            onJump={jumpToLatest}
                          />
                        </>
                      );
                    }}
                  </Show>
                </div>
                <div
                  class={[
                    "otk-transcript-notifications",
                    POPOVER_BLOCK_CLEARANCE,
                  ]}
                >
                  {props.transcriptOverlay}
                </div>
              </div>
              <div class="otk-session-docks" hidden={!auxiliaryVisible()}>
                <For
                  each={docks()}
                  keyed={(dock) => dock.id}
                >
                  {(dock) => (
                    <div
                      class="otk-session-dock-item otk-composer-surface"
                      hidden={!props.dockHost ||
                        !dock().visible(sessionPorts, props.dockHost)}
                    >
                      {dock().component()}
                    </div>
                  )}
                </For>
              </div>
            </div>
            <ComposerTakeovers
              hasDraft={draftHasInput(props.draft)}
              hideDestination={props.waitingExecution}
              frameNotice={props.waitingNotice}
              discardDraft={props.discardDraft}
              focusNotice={() => noticeControl?.focus()}
              suspended={props.composerSuspended}
              notice={noticed() ? composerNotice : undefined}
              takeoverNotice={noticed() || !!failures().takeoverFeedback
                ? takeoverNotice
                : undefined}
            >
              {(suspended) => (
                <div class={["otk-composer-stack", {}]}>
                  <Show when={props.onStartOwner && props.executionOwner}>
                    {(owner) => (
                      <StoppedExecutionNotice
                        owner={owner()}
                        start={props.onStartOwner!}
                      />
                    )}
                  </Show>
                  <div
                    class={["otk-composer-input", {}]}
                  >
                    <Prompt
                      owner={props.executionOwner}
                      ownerDetails={props.ownerDetails}
                      onManageOwnerProviders={props.onManageOwnerProviders}
                      onOpenOwnerDrain={props.onOpenOwnerDrain}
                      collapsed={props.composerCollapsed}
                      onJoin={props.onJoinComposer}
                      suspended={suspended() || !!props.onStartOwner}
                      sendingUnavailable={props.sendingUnavailable}
                      canEnqueue={props.canEnqueue}
                      context={resolveSessionSelectionContext(
                        props.latestPrompt,
                        props.info?.selection,
                        props.sessionSelectionPending,
                        sessionPorts?.ledger?.pendingSelection(),
                      )}
                      activity={props.activity}
                      deliveryVerdict={props.deliveryVerdict}
                      value={props.draft}
                      connected={props.connected}
                      onChange={writeDraft}
                      captureDraftWriter={props.captureDraftWriter}
                      captureSend={props.captureSend}
                      onSubmit={props.onPrompt}
                      onStop={props.onStop}
                      progress={() => failures().composerProgress}
                      submitProgress={() => failures().composerSubmitProgress}
                      commandProgress={() =>
                        failures().composerCommandProgress ??
                          commandProgress(sessionPorts?.ledger)}
                    />
                  </div>
                </div>
              )}
            </ComposerTakeovers>
          </section>
        </PathProvider>
      </TranscriptContext>
    </HighlightProvider>
  );
}
