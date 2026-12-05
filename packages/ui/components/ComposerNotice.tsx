// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { CloseIcon } from "./ChromeIcons.tsx";
import type { FittedAction } from "./FittedActions.tsx";
import NoticeFrame, { NoticeRow } from "./NoticeFrame.tsx";

export function noticeDismiss(label: string, run: () => void): FittedAction {
  return {
    key: "dismiss",
    label,
    title: "Composer notice - hide this notice without changing the draft.",
    icon: CloseIcon,
    run,
  };
}

export default function ComposerNotice(props: { children: Element }): Element {
  return <NoticeFrame>{props.children}</NoticeFrame>;
}

export function ComposerNoticeRow(
  props: Parameters<typeof NoticeRow>[0],
): Element {
  return <NoticeRow {...props} />;
}
