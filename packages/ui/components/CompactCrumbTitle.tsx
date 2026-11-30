// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";

const omission = " ... ";

/** Keep the first word and fit the tail; measure the tail's minimum cell. */
export default function CompactCrumbTitle(props: {
  title: string;
  measure?: boolean;
}) {
  const at = () => props.title.search(/\s/);
  const tail = () => at() < 0 ? "" : props.title.slice(at()).trim();
  return (
    <span class="otk-trail-compact-title">
      <span class="otk-trail-first">
        {at() < 0 ? props.title : props.title.slice(0, at())}
      </span>
      <Show when={tail()}>
        <span class="otk-trail-ellipsis">{omission}</span>
        <span class="otk-trail-tail">
          <span>{props.measure ? tail().slice(-1) : tail()}</span>
        </span>
      </Show>
    </span>
  );
}
