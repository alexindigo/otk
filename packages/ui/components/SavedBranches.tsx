// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./SavedBranches.css" with { type: "text" };
import { clockTitle } from "./Clock.tsx";
import { createMemo, For, Show } from "solid-js";
import {
  age,
  branchDraftLabels,
  type BranchHistory,
  type Feedback,
  isReplaced,
  savedBranchProjection,
  savedPromptDraft,
} from "@otk/client";
import type { Preferences } from "@otk/protocol";
import { NoticeRow } from "./NoticeFrame.tsx";
import { renderNoticeRecord } from "./notice-record-layout.tsx";
import { RevertIcon } from "./ChromeIcons.tsx";
import Message from "./Message.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import VirtualList from "./VirtualList.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import FittedActions, { type FittedAction } from "./FittedActions.tsx";
import TimeText from "./TimeText.tsx";
import { unsettled } from "./Unsettled.tsx";
import { TranscriptSnapshot } from "../features/transcript-context.tsx";
export function RevertSendChoice(
  props: { owner: BranchHistory; feedback?: Feedback },
): import("solid-js").Element {
  const choice = () => props.owner.state.permanence;
  const perform = (action: () => Promise<void>) => {
    void action().catch((cause) => props.owner.fail(cause));
  };
  return (
    <Show when={choice()}>
      {(pending) => (
        <div class="otk-permanence-choice">
          <NoticeRow>
            Sending makes the revert permanent
          </NoticeRow>
          <NoticeRow>
            <FittedActions
              items={[
                {
                  key: "save",
                  label: pending().saving ? "Saving copy..." : "Save copy",
                  disabled: pending().saving ||
                    !!props.owner.preservationWarning(),
                  title: [
                    "Earlier branch - save a copy before sending.",
                    props.owner.preservationWarning(),
                  ].filter(Boolean).join(" "),
                  run: () => perform(() => props.owner.saveCopy()),
                },
                {
                  key: "send",
                  label: "Send anyway",
                  title:
                    "Earlier branch - continue without saving a separate copy.",
                  disabled: pending().saving,
                  run: () => perform(() => props.owner.sendAnyway()),
                },
                {
                  key: "cancel",
                  label: "Cancel",
                  title: "Pending message - cancel sending and keep the draft.",
                  run: () => props.owner.cancelSend(),
                },
              ]}
            />
          </NoticeRow>
        </div>
      )}
    </Show>
  );
}

export function SavedBranchNotice(
  props: {
    owner: BranchHistory;
    feedback?: Feedback;
    recoveryVisible?: boolean;
    statusVisible?: boolean;
  },
) {
  const state = () => props.owner.state;
  const perform = (action: () => void) => {
    try {
      action();
    } catch (cause) {
      props.owner.fail(cause);
    }
  };
  return (
    <>
      <Show
        when={props.recoveryVisible !== false && state().recovery &&
          !state().permanence}
      >
        <NoticeRow>
          <BranchCopyRecovery owner={props.owner} />
        </NoticeRow>
      </Show>
      <Show when={props.statusVisible !== false && state().pending}>
        <NoticeRow
          icon={RevertIcon}
          recordLayout={renderNoticeRecord}
          role="status"
        >
          Saving the earlier conversation...
        </NoticeRow>
      </Show>
      <Show when={state().choice}>
        {(choice) => (
          <div class="otk-saved-choice">
            <p>
              Your current draft and the {choice().label.toLowerCase()}{" "}
              are both kept. Which should be in the composer?
            </p>
            <div class="otk-control-row">
              <button
                {...tooltip(
                  "Saved branch review - apply the change described above.",
                )}
                type="button"
                class="otk-pill"
                onClick={() => perform(() => props.owner.choose(true))}
              >
                Use {choice().label.toLowerCase()}
              </button>
              <button
                {...tooltip(
                  "Saved branch review - close without making the change.",
                )}
                type="button"
                class="otk-pill"
                onClick={() => props.owner.choose(false)}
              >
                Keep current draft
              </button>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
export function BranchCopyRecovery(props: { owner: BranchHistory }) {
  return <FittedActions items={branchCopyRecoveryActions(props.owner)} />;
}

export function branchCopyRecoveryActions(
  owner: BranchHistory,
): FittedAction[] {
  return [
    {
      key: "retry",
      label: owner.state.pending ? "Saving copy..." : "Retry",
      title: "Earlier branch - retry saving a separate copy.",
      disabled: owner.state.pending,
      run: () => {
        void owner.retryCopy().catch((cause) => owner.fail(cause));
      },
    },
    {
      key: "keep",
      label: "Keep without a saved copy",
      disabled: owner.state.pending,
      title: "Earlier branch - continue without saving a separate copy.",
      run: () => owner.keepWithoutCopy(),
    },
  ];
}
export default function SavedBranches(
  props: {
    owner: BranchHistory;
    prefs: Preferences;
    onOpenChild(id: string): void;
  },
) {
  const branch = () =>
    props.owner.state.branches.find((b) => b.id === props.owner.state.opened);
  const deleting = () =>
    props.owner.state.deleting?.includes(branch()?.id ?? "") ?? false;
  const deletePaint = () =>
    unsettled(
      deleting()
        ? {
          settled: "var(--otk-muted, currentColor)",
          requested: "currentColor",
        }
        : undefined,
    );
  const committed = createMemo(() => {
    const saved = branch();
    return saved && isReplaced(saved)
      ? age(saved.committedAt!, Date.now())
      : undefined;
  });
  const projection = createMemo(() =>
    savedBranchProjection(branch(), props.prefs.showCost)
  );
  const perform = (action: () => void) => {
    try {
      action();
    } catch (cause) {
      props.owner.fail(cause);
    }
  };
  let viewport: HTMLDivElement | undefined;
  return (
    <Show when={branch()}>
      {(saved) => (
        <TranscriptSnapshot>
          <section
            class="otk-saved-branch"
            role="region"
            aria-label="Saved earlier branch"
          >
            <header class="otk-saved-toolbar">
              <div class="otk-saved-toolbar-content otk-control-row">
                <h2 class="otk-control-label otk-control-grow">
                  Saved earlier branch
                </h2>
                <button
                  {...tooltip(
                    "Live conversation - return from this saved branch.",
                  )}
                  type="button"
                  class="otk-pill"
                  onClick={() => props.owner.open()}
                >
                  Back to live conversation
                </button>
                <button
                  {...tooltip(
                    "Saved branch - start the review to delete this copy.",
                  )}
                  type="button"
                  class={["otk-pill", deletePaint()?.class]}
                  aria-busy={deletePaint()?.["aria-busy"]}
                  style={deletePaint()?.style}
                  disabled={deleting()}
                  onClick={() => perform(() => props.owner.delete(saved().id))}
                >
                  Delete saved branch
                </button>
              </div>
            </header>
            <ScrollRegion
              axis="y"
              class="otk-saved-messages"
              ref={(element) => {
                viewport = element;
              }}
            >
              <div class="otk-saved-header">
                <p>
                  <Show
                    when={committed()}
                    fallback="Saved before a revert, not replaced"
                  >
                    {(time) => (
                      <>
                        Replaced when a revert was committed{" "}
                        <TimeText time={time()} />
                        {time().word ? "" : " ago"}
                      </>
                    )}
                  </Show>
                </p>
                <p>
                  You can read this copy and reuse its prompts. Files are not
                  restored.
                </p>
                <p>
                  Saved on this server {clockTitle(saved().created)}{" "}
                  ({saved().bytes.toLocaleString()}{" "}
                  bytes). Kept until you delete it.
                </p>
                <Show when={props.owner.state.branches.length > 1}>
                  <nav
                    class="otk-control-row"
                    aria-label="Saved branches"
                    data-otk-selection="horizontal"
                  >
                    <For each={props.owner.state.branches} keyed={(b) => b.id}>
                      {(b) => (
                        <button
                          {...tooltip(
                            "Saved branch - open its retained conversation.",
                          )}
                          type="button"
                          data-otk-selection="horizontal"
                          {...selection({
                            selected: b().id === saved().id,
                            kind: "current",
                            class: "otk-pill",
                          })}
                          onClick={() => props.owner.open(b().id)}
                        >
                          <SelectionContent>
                            {clockTitle(b().created)}
                          </SelectionContent>
                        </button>
                      )}
                    </For>
                  </nav>
                </Show>
                <For
                  each={saved().drafts}
                  keyed={(d) => d.label + JSON.stringify(d.value)}
                >
                  {(draft) => (
                    <div class="otk-control-row">
                      <span
                        class="otk-control-label otk-control-grow"
                        title={draft().value.input}
                      >
                        {draft().label}:{" "}
                        {draft().value.input || (draft().value.chips.length
                          ? "Attachments"
                          : "Empty draft")}
                      </span>
                      <button
                        {...tooltip(
                          "Saved draft - load this text back into the composer.",
                        )}
                        type="button"
                        class="otk-pill"
                        onClick={() =>
                          perform(() =>
                            props.owner.reuse(
                              saved().id,
                              draft().value,
                              branchDraftLabels.savedDraft,
                            )
                          )}
                      >
                        Use draft: {draft().label}
                      </button>
                    </div>
                  )}
                </For>
              </div>
              <VirtualList
                keys={projection().replyIDs}
                label="Saved branch messages"
                viewport={() => viewport}
                samples={[{
                  role: "reply",
                  class: "otk-window-reply-estimate",
                }]}
                role={() => "reply"}
                overscan={0}
                render={(id) => (
                  <Show when={projection().repliesByID[id]}>
                    {(reply) => {
                      const prompt = () =>
                        saved().prompts.find((p) =>
                          p.messageID === reply().message.id
                        );
                      return (
                        <div class="otk-saved-message">
                          <Message
                            message={reply().message}
                            ownerID={reply().key}
                            segments={reply().segments}
                            isTailRun={reply().isTailRun}
                            prefs={props.prefs}
                            directory={saved().session.directory}
                            permissions={[]}
                            onOpenChild={props.onOpenChild}
                            queued={false}
                            readOnly
                            inlineWork
                            presentation={projection().presentations[id]}
                          />
                          <Show when={prompt()}>
                            {(p) => (
                              <div class="otk-saved-reuse">
                                <button
                                  {...tooltip(
                                    "Saved message - restore this text to the composer.",
                                  )}
                                  type="button"
                                  class="otk-pill"
                                  onClick={() =>
                                    perform(() =>
                                      props.owner.reuse(
                                        saved().id,
                                        savedPromptDraft(p().entry),
                                        branchDraftLabels.savedPrompt,
                                      )
                                    )}
                                >
                                  Reuse prompt
                                </button>
                              </div>
                            )}
                          </Show>
                        </div>
                      );
                    }}
                  </Show>
                )}
              />
            </ScrollRegion>
          </section>
        </TranscriptSnapshot>
      )}
    </Show>
  );
}
