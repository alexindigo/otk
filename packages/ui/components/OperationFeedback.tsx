// SPDX-License-Identifier: LGPL-3.0-only
import { errorFeedback, type Feedback } from "@otk/client";
import { createMemo, type Element, Show } from "solid-js";
import { noticeDismiss } from "./ComposerNotice.tsx";
import { NoticeRow } from "./NoticeFrame.tsx";
import { renderNoticeRecord } from "./notice-record-layout.tsx";
import { ActivityIcon } from "./ChromeIcons.tsx";
import "./OperationFeedback.css" with { type: "text" };
import { feedbackState } from "./feedback-state.ts";
import FailureContent, { type FailureFeedbackRow } from "./FailureContent.tsx";

/** Content only: its consumer owns the one joined notice frame and target. */
export default function OperationFeedback(
  props: {
    feedback: Feedback;
    icon?: () => Element;
    control?(control: { focus(): void }): void;
    focusHome?(): void;
    onReveal?(messageID: string): void;
    onDismiss?(): void;
    dismissLabel?: string;
    extraActions?: FailureFeedbackRow["actions"];
  },
): Element {
  const feedback = createMemo(() => errorFeedback(props.feedback)!);
  const dismiss = () => props.onDismiss ?? props.feedback.dismiss;
  let frame: { focus(): void } | undefined;
  const row = (content: FailureFeedbackRow) => (
    <NoticeRow
      focusable
      control={(control) => {
        frame = control;
        props.control?.(control);
      }}
      icon={content.icon}
      recordLayout={renderNoticeRecord}
      {...feedbackState({
        feedback: feedback(),
        class: "otk-operation-feedback",
      })}
      actions={dismiss()
        ? [
          ...content.actions,
          noticeDismiss(props.dismissLabel ?? "Dismiss notice", dismiss()!),
        ]
        : content.actions}
    >
      {content.label}
    </NoticeRow>
  );
  return (
    <Show
      when={feedback().failure}
      fallback={row({
        icon: () => props.icon?.() ?? <ActivityIcon />,
        label: (
          <span class="otk-control-label" title={props.feedback.text}>
            {props.feedback.text}
          </span>
        ),
        get actions() {
          return [
            ...(props.feedback.action
              ? [{ key: "recover", ...props.feedback.action }]
              : []),
            ...(props.extraActions ?? []),
          ];
        },
      })}
    >
      {(failure) => (
        <FailureContent
          failure={failure()}
          action={feedback().action}
          onReveal={props.onReveal}
          icon={props.icon}
          placement="feedback"
          focusHome={() => {
            frame?.focus();
            if (document.activeElement === document.body) props.focusHome?.();
          }}
          row={row}
        />
      )}
    </Show>
  );
}
