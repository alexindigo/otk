// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionIndicator } from "@otk/client";
import { Show } from "solid-js";
import { ContainerIcon, ServerIcon } from "./ChromeIcons.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { executionStatuses } from "./ExecutionStatus.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import { factHelp } from "./tooltip.ts";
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
    return {
      name,
      details: [template, [status()?.word, sessions].filter(Boolean).join(", ")]
        .filter(Boolean).join("\n"),
      source,
    };
  };
  const native = nativeAttributes(() => factHelp(hint()));
  return (
    <span
      ref={native.ref}
      class="otk-owner-indicator"
      data-owner-kind={props.owner.kind}
      data-small={props.small || undefined}
      data-otk-focus="content"
      role="img"
      tabindex={0}
      {...native.attributes}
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
