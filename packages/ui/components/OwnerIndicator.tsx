// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionIndicator } from "@otk/client";
import { Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import { ContainerIcon, ServerIcon } from "./ChromeIcons.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import {
  effectiveExecutionStatus,
  executionStatuses,
} from "./ExecutionStatus.tsx";
import { fittedActionControl } from "./fitted-action-control.ts";
import { nativeAttributes } from "./native-attributes.ts";
import { factHelp } from "./tooltip.ts";
import "./OwnerIndicator.css" with { type: "text" };

export default function OwnerIndicator(
  props: {
    owner: ExecutionIndicator;
    small?: boolean;
    onOpenDrain?(owner: ExecutionIndicator): void;
  },
) {
  const effective = () =>
    effectiveExecutionStatus(props.owner.status, props.owner.drain);
  const status = () => {
    const value = effective();
    return value ? executionStatuses[value] : undefined;
  };
  const drainBlocked = () => effective() === "drain-blocked";
  const interactive = () => drainBlocked() && !!props.onOpenDrain;
  const hint = () => {
    const { name, count, source, drain } = props.owner;
    const sessions = count === undefined
      ? undefined
      : `${count} ${count === 1 ? "session" : "sessions"}`;
    const missing = drainBlocked() && drain?.missingModels?.length
      ? `Missing: ${drain.missingModels.join(", ")}`
      : undefined;
    const actionHint = interactive() ? "Click for details" : undefined;
    return {
      name,
      details: [status()?.word, missing, sessions, actionHint]
        .filter(Boolean)
        .join(", "),
      source,
    };
  };
  const native = nativeAttributes(() => factHelp(hint()));
  const artwork = () => (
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
  );
  return (
    <Show
      when={interactive()}
      fallback={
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
          {artwork()}
        </span>
      }
    >
      <ActionButton
        action={fittedActionControl(() => ({
          run: () => props.onOpenDrain?.(props.owner),
        }))}
        class="otk-owner-indicator otk-owner-indicator-button"
        label={[hint().name, hint().details, hint().source]
          .filter(Boolean)
          .join("\n")}
        tooltip={[hint().name, hint().details, hint().source]
          .filter(Boolean)
          .join(" - ")}
        attributes={{
          "data-owner-kind": props.owner.kind,
          "data-small": props.small ? "true" : undefined,
          "data-drain-blocked": "true",
          "data-otk-focus": "content",
        }}
      >
        {artwork()}
      </ActionButton>
    </Show>
  );
}
