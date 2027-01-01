// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  OwnerDetailsView,
  OwnerProviderView,
} from "@otk/client";
import { For, Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import Disclosure from "./Disclosure.tsx";
import ExecutionStatus from "./ExecutionStatus.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import ScalarMeter from "./ScalarMeter.tsx";
import type { ExecutionDisplayStatus } from "./execution-status.ts";
import "./OwnerDetailsPopover.css" with { type: "text" };

function OwnerProviderRow(props: { row: OwnerProviderView }) {
  return (
    <div class="otk-owner-provider" data-quota-state={props.row.quotaState}>
      <div class="otk-owner-provider-heading">
        <strong class="otk-control-label">{props.row.name}</strong>
        <ChromeMeta>{props.row.status}</ChromeMeta>
      </div>
      <For
        each={props.row.accounts}
        keyed={(row) =>
          row.id}
      >
        {(account) => (
          <div class="otk-owner-account">
            <span class="otk-owner-account-identity">{account().identity}</span>
            <ChromeMeta>{account().auth}</ChromeMeta>
            <ChromeMeta>{account().status}</ChromeMeta>
          </div>
        )}
      </For>
      <Show when={props.row.quotaNote}>
        <ChromeMeta>{props.row.quotaNote}</ChromeMeta>
      </Show>
      <Show when={props.row.quotaPlan}>
        <ChromeMeta>{props.row.quotaPlan}</ChromeMeta>
      </Show>
      <For
        each={props.row.windows}
        keyed={(row) =>
          row.id}
      >
        {(window) => (
          <div class="otk-owner-quota">
            <div class="otk-owner-quota-caption">
              <span>{window().label}</span>
              <ChromeMeta>{window().reset}</ChromeMeta>
            </div>
            <div class="otk-owner-quota-lane">
              <ScalarMeter
                variant="quota"
                percent={window().percent}
                tone={window().tone}
                reading={{
                  label: window().label,
                  description: window().percentLabel,
                }}
              />
              <span>{window().percentLabel}</span>
            </div>
            <Show when={window().detail}>
              <ChromeMeta>{window().detail}</ChromeMeta>
            </Show>
          </div>
        )}
      </For>
      <For each={props.row.budgets} keyed={(row) => row.id}>
        {(budget) => (
          <div class="otk-owner-budget">
            <span>{budget().label}</span>
            <span>{budget().amount}</span>
            <ChromeMeta>{budget().reset}</ChromeMeta>
          </div>
        )}
      </For>
    </div>
  );
}

/** Data and callbacks only; the shared Popover owns the overlay and focus. */
export default function OwnerDetailsPopover(props: {
  view: OwnerDetailsView;
  status?: ExecutionDisplayStatus;
  refresh?: ActionControl;
  manage?: ActionControl;
  drain?: ActionControl;
}) {
  return (
    <div class="otk-owner-details">
      <header class="otk-owner-details-header">
        <strong>{props.view.owner.name}</strong>
        <Show when={props.status}>
          {(status) => <ExecutionStatus status={status()} />}
        </Show>
        <ChromeMeta>{props.view.sessions}</ChromeMeta>
        <Show when={props.view.source}>
          <ChromeMeta>{props.view.source}</ChromeMeta>
        </Show>
      </header>
      <section
        class="otk-owner-details-providers"
        aria-label="Providers and accounts"
      >
        <h3>Providers & accounts</h3>
        <Show when={props.view.loadingProviders}>
          <p role="status">Loading providers...</p>
        </Show>
        <Show when={props.view.error}>
          <p role="status">{props.view.error}</p>
        </Show>
        <Show when={props.view.providersEmpty}>
          <p>No providers available</p>
        </Show>
        <For each={props.view.providers} keyed={(row) => row.id}>
          {(row) => <OwnerProviderRow row={row()} />}
        </For>
        <Show when={props.view.available.length}>
          <Disclosure
            kind="source"
            identity={{
              scope: props.view.owner.instance ?? "host",
              id: "owner-available-providers",
            }}
            variant="label"
            label={props.view.availableLabel}
            hasContent={() => true}
          >
            {() => (
              <For each={props.view.available} keyed={(row) => row.id}>
                {(row) => <OwnerProviderRow row={row()} />}
              </For>
            )}
          </Disclosure>
        </Show>
      </section>
      <Show when={props.view.otherQuotas.length}>
        <section class="otk-owner-details-providers" aria-label="Usage quotas">
          <h3>Usage quotas</h3>
          <For each={props.view.otherQuotas} keyed={(row) => row.id}>
            {(row) => <OwnerProviderRow row={row()} />}
          </For>
        </section>
      </Show>
      <footer class="otk-owner-details-footer">
        <ChromeMeta>{props.view.updated}</ChromeMeta>
        <div class="otk-control-row">
          <Show when={props.refresh}>
            {(action) => (
              <ActionButton
                action={action()}
                autofocus
                busy={props.view.loadingQuota}
                pendingLabel="Refreshing usage"
              >
                Refresh
              </ActionButton>
            )}
          </Show>
          <Show when={props.manage}>
            {(action) => (
              <ActionButton action={action()}>Manage providers</ActionButton>
            )}
          </Show>
          <Show when={props.drain}>
            {(action) => (
              <ActionButton action={action()}>Drain details</ActionButton>
            )}
          </Show>
        </div>
      </footer>
    </div>
  );
}
