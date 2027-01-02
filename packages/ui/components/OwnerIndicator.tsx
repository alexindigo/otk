// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionIndicator, OwnerDetails } from "@otk/client";
import { projectOwnerDetails } from "@otk/client";
import { Show } from "solid-js";
import { ContainerIcon, ServerIcon } from "./ChromeIcons.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { fittedActionControl } from "./fitted-action-control.ts";
import { factHelp } from "./tooltip.ts";
import Popover from "./surface/Popover.tsx";
import OwnerDetailsPopover from "./OwnerDetailsPopover.tsx";
import {
  ownerDetailsRefreshAction,
  ownerIndicatorView,
} from "./owner-indicator.ts";
import "./OwnerIndicator.css" with { type: "text" };

export default function OwnerIndicator(props: {
  owner: ExecutionIndicator;
  small?: boolean;
  details?: OwnerDetails;
  onManageProviders?(): void;
  onOpenDrain?(owner: ExecutionIndicator): void;
}) {
  const presentation = () => ownerIndicatorView(props.owner, !!props.details);
  const view = () =>
    props.details?.view() ?? projectOwnerDetails({
      owner: props.owner,
      integrations: [],
      tools: [],
      error: "Provider details unavailable here",
    });
  return (
    <Popover
      label="Container details"
      triggerLabel={factHelp(presentation().help)["aria-label"]}
      triggerClass={props.small
        ? "otk-owner-indicator is-small"
        : "otk-owner-indicator"}
      triggerAttributes={factHelp(presentation().help)}
      size="content"
      onOpen={props.details?.open}
      onClose={props.details?.close}
      trigger={
        <span
          class="otk-owner-artwork"
          data-owner-kind={props.owner.kind}
          data-small={props.small || undefined}
        >
          <Show
            when={!presentation().host}
            fallback={<ServerIcon size={props.small ? "compact" : "chrome"} />}
          >
            <ContainerIcon size={props.small ? "compact" : "chrome"} />
            <Show when={presentation().led}>
              {(led) => <ExecutionLed tiny state={led()} />}
            </Show>
          </Show>
        </span>
      }
    >
      <OwnerDetailsPopover
        view={view()}
        status={presentation().effective}
        refresh={props.details && ownerDetailsRefreshAction(props.details)}
        manage={props.onManageProviders && fittedActionControl(() => ({
          run: props.onManageProviders!,
        }))}
        drain={presentation().blocked && props.onOpenDrain
          ? fittedActionControl(() => ({
            run: () => props.onOpenDrain?.(props.owner),
          }))
          : undefined}
      />
    </Popover>
  );
}
