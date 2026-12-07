// SPDX-License-Identifier: LGPL-3.0-only
import type { TokenCount } from "@otk/client";
import { CreditsIcon } from "./ChromeIcons.tsx";
import "./UsageTokenCount.css" with { type: "text" };

export default function UsageTokenCount(
  props: { count: TokenCount; reserveLabelSpace?: boolean },
) {
  return (
    <span
      class={["otk-token-count", {
        "otk-token-count-reserved": props.reserveLabelSpace,
      }]}
      role="img"
      aria-label={props.count.label}
      title={props.count.label}
    >
      <span class="otk-token-count-face">
        {props.count.display}
        <CreditsIcon />
      </span>
    </span>
  );
}
