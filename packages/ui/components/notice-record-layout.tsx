// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type { NoticeRecordLayout } from "./NoticeFrame.tsx";
import RecordRow from "./RecordRow.tsx";

/** In-flow notices can offer fitted actions; overlay rows need only content. */
export function renderNoticeRecord(
  props: Parameters<NoticeRecordLayout>[0],
): Element {
  return (
    <RecordRow icon={props.icon} actions={props.actions}>
      {props.children}
    </RecordRow>
  );
}
