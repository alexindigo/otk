// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionIndicator } from "@otk/client";
import { Show } from "solid-js";
import { ContainerIcon, ServerIcon } from "./ChromeIcons.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { executionStatuses } from "./ExecutionStatus.tsx";
import { tooltip } from "./tooltip.ts";
import "./OwnerIndicator.css" with { type: "text" };

export default function OwnerIndicator(
  props: { owner: ExecutionIndicator; small?: boolean },
) {
  const status = () =>
    props.owner.status && executionStatuses[props.owner.status];
  const hint = () => {
    const { name, template, count, source } = props.owner;
    const sessions = count === undefined
      ? undefined
      : `${count} ${count === 1 ? "session" : "sessions"}`;
    return [
      name,
      template,
      [status()?.word, sessions].filter(Boolean).join(", "),
      source,
    ].filter(Boolean).join("\n");
  };
  return (
    <span
      class="otk-owner-indicator"
      data-owner-kind={props.owner.kind}
      data-small={props.small || undefined}
      role="img"
      aria-label={hint()}
      tabindex={0}
      {...tooltip(hint(), true)}
    >
      <Show when={props.owner.kind !== "host-custom"} fallback={<ServerIcon />}>
        <ContainerIcon />
        <Show when={status()}>
          {(value) => (
            <span aria-hidden="true">
              <ExecutionLed tiny state={value().led} />
            </span>
          )}
        </Show>
      </Show>
    </span>
  );
}
