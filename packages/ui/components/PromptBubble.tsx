// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import type { PromptActionKey, PromptView } from "@otk/client";
import { inlinePromptActions } from "../features/prompt-actions.ts";
import type { ContentTarget } from "../features/content-target.ts";
import ActivityIndicator from "./ActivityIndicator.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import { ActivityIcon } from "./ChromeIcons.tsx";
import MessageFooter from "./MessageFooter.tsx";
import NoticeFrame, { NoticeRow } from "./NoticeFrame.tsx";
import { renderNoticeRecord } from "./notice-record-layout.tsx";
import "./PromptBubble.css" with { type: "text" };

const actionKey: Record<PromptActionKey, string> = {
  copy: "copy",
  recall: "edit",
  revert: "revert",
  checkSend: "check-send",
  recoverDraft: "recover-draft",
  sendAgain: "send-again",
  sendAnyway: "send-anyway",
};

/** Active handoff and busy-session queued delivery spin; an idle paused queue does not. */
export function showPromptDeliverySpinner(
  view: Pick<PromptView, "unsettled" | "waiting" | "paused">,
): boolean {
  return !!(view.unsettled || view.waiting && !view.paused);
}

/** One template for every prompt bubble's footer and notice: the label and
 * every action come from the prompt's single view. */
export default function PromptBubble(props: {
  at: number;
  view: PromptView;
  target: ContentTarget;
  readOnly?: boolean;
  metadata?: Element;
  run(action: PromptActionKey): void;
}) {
  return (
    <>
      <MessageFooter
        class="otk-user-meta"
        at={props.at}
        actions={props.readOnly ? undefined : {
          kind: "prompt",
          target: props.target,
        }}
      >
        {props.metadata}
        <Show when={props.view.origin}>
          {(origin) => <ChromeMeta>{origin()}</ChromeMeta>}
        </Show>
        <Show when={props.view.label}>
          <ChromeMeta
            class={props.view.waiting
              ? "otk-send-meta otk-queued"
              : "otk-send-meta"}
          >
            <Show when={showPromptDeliverySpinner(props.view)}>
              <ActivityIndicator small decorative />
            </Show>
            {props.view.label}
          </ChromeMeta>
        </Show>
      </MessageFooter>
      <Show when={!props.readOnly && props.view.notice}>
        {(notice) => (
          <NoticeFrame class="otk-prompt-notice">
            <NoticeRow
              icon={ActivityIcon}
              recordLayout={renderNoticeRecord}
              role="status"
              actions={inlinePromptActions(props.view).map((key) => ({
                key: actionKey[key],
                label: props.view.actions[key].label,
                run: () => props.run(key),
              }))}
            >
              {notice()}
            </NoticeRow>
          </NoticeFrame>
        )}
      </Show>
    </>
  );
}
