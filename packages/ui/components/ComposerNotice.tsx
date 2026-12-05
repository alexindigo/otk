// SPDX-License-Identifier: LGPL-3.0-only
import { CloseIcon } from "./ChromeIcons.tsx";
import type { FittedAction } from "./FittedActions.tsx";

// Keep the public composer names without another rendering layer.
export { default, NoticeRow as ComposerNoticeRow } from "./NoticeFrame.tsx";

export function noticeDismiss(label: string, run: () => void): FittedAction {
  return {
    key: "dismiss",
    label,
    title: "Composer notice - hide this notice without changing the draft.",
    icon: CloseIcon,
    run,
  };
}
