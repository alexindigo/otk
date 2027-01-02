// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { useOperationReporter } from "../keyboard/context.tsx";
import "./RightPanel.css" with { type: "text" };
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import { createMemo, type Element, For, Show } from "solid-js";
import {
  type CapabilityName,
  type Preferences,
  SHELL_WIDTHS,
} from "@otk/protocol";
import { useUiRegistries } from "../registries/context.tsx";
import { createResize } from "./resize.ts";
import { nativeAttributes } from "./native-attributes.ts";
import SidebarRail from "./SidebarRail.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import PaneState from "./PaneState.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import { contextTarget } from "./context-target.ts";
import type { PanelPresentation } from "../state/panel-presentation.ts";
import type { PanelViewState } from "../registries/shell.ts";
import { panelViewFeedback } from "./panel-view.ts";

/** A feature-agnostic host. Registrations own their content and read public
 * context ports; the panel owns only layout and view selection. */
export default function RightPanel(props: {
  layout: Preferences["shellLayout"];
  presentation?: PanelPresentation;
  regionID?: string;
  collapseToggle?: Element;
  ready: boolean;
  controlsReady: boolean;
  viewState?: (viewId: string) => PanelViewState;
  supports(capability: CapabilityName): boolean;
  onLayout(patch: Partial<Preferences["shellLayout"]>): Promise<void>;
}): import("solid-js").Element {
  const registry = useUiRegistries().panels;
  const views = createMemo(() => registry.available(props.supports));
  const unresolved = createMemo(() =>
    views().some((v) => v.id === props.layout.rightView)
      ? undefined
      : props.viewState?.(props.layout.rightView ?? "")
  );
  const feedback = createMemo(() => panelViewFeedback(unresolved()));
  const active = createMemo(() =>
    views().find((v) => v.id === props.layout.rightView) ??
      (unresolved() ? undefined : views()[0])
  );
  const report = useOperationReporter();
  const fail = (cause: unknown) =>
    report(cause, { actionLabel: "Saving panel layout" });
  const bounds = SHELL_WIDTHS.right;
  const collapsed = () => props.layout.rightCollapsed;
  const sheet = () => props.presentation === "sheet";
  const resize = createResize({
    width: () => props.layout.rightWidth ?? bounds.default,
    ready: () => props.ready && !collapsed() && !sheet(),
    direction: -1,
    bounds,
    save: (rightWidth) => props.onLayout({ rightWidth }),
    fail,
  });
  const width = resize.width;
  const native = nativeAttributes(() => resize.handlers);
  const save = async (patch: Partial<Preferences["shellLayout"]>) => {
    if (!props.ready) return;
    try {
      await props.onLayout(patch);
    } catch (error) {
      fail(error);
    }
  };
  function Views(input: { rail: boolean }) {
    return (
      <div
        class={input.rail ? "otk-panel-rail-icons" : "otk-panel-icons"}
        role="tablist"
        aria-label="Right panel views"
        aria-orientation={input.rail ? "vertical" : "horizontal"}
      >
        <For each={props.controlsReady ? views() : []} keyed={(v) => v.id}>
          {(view) => (
            <button
              type="button"
              disabled={!props.ready}
              {...selection({
                class: "otk-icon-button otk-navigation" +
                  (input.rail ? " otk-panel-rail-button" : ""),
                kind: "selected",
                selected: active()?.id === view().id,
              })}
              data-otk-selection={input.rail ? "vertical" : "horizontal"}
              role="tab"
              {...tooltip(
                view().description ?? `${view().title} - show this panel.`,
              )}
              aria-label={view().title}
              aria-controls="otk-panel-content"
              data-panel-view={view().id}
              onClick={() =>
                void save({ rightView: view().id, rightCollapsed: false })}
            >
              <SelectionContent class="otk-control-icon-selection">
                <ControlIcon>
                  <span class="otk-panel-view-icon" aria-hidden="true">
                    {view().icon()}
                  </span>
                </ControlIcon>
              </SelectionContent>
            </button>
          )}
        </For>
      </div>
    );
  }
  return (
    <SidebarRail
      ref={contextTarget(() => ({
        kind: "panel",
        area: true,
        data: undefined,
      }))}
      label={collapsed() ? "Right panel rail" : "Right panel"}
      class={collapsed() ? "otk-right-rail" : "otk-right-panel"}
      side="right"
      collapsed={collapsed()}
      width={sheet() ? undefined : width()}
      header={
        <div
          class={[
            "otk-panel-header",
            { "is-collapsed": collapsed(), "is-sheet": sheet() },
          ]}
        >
          <Show when={sheet()}>{props.collapseToggle}</Show>
          <Show when={!collapsed()}>
            <Views rail={false} />
          </Show>
          <Show when={!sheet()}>{props.collapseToggle}</Show>
        </div>
      }
      body={
        <>
          <Show when={collapsed()}>
            <ScrollRegion class="otk-panel-rail-body">
              <Views rail />
            </ScrollRegion>
          </Show>
          <div id={props.regionID} class="otk-panel-body" hidden={collapsed()}>
            <Show
              when={!props.layout.rightCollapsed && active()}
              keyed
              fallback={
                <PaneState
                  message={unresolved() === "loading"
                    ? "Loading panel..."
                    : unresolved()
                    ? undefined
                    : "No available views."}
                >
                  <FeedbackStatus feedback={feedback()} fullReason />
                </PaneState>
              }
            >
              {(view) => (
                <section
                  id="otk-panel-content"
                  class="otk-panel-content"
                  role="tabpanel"
                  aria-label={view.title}
                >
                  <h2>{view.title}</h2>
                  <view.component />
                </section>
              )}
            </Show>
          </div>
        </>
      }
      resizer={
        <Show when={!collapsed() && !sheet()}>
          <div
            class="otk-panel-resizer"
            ref={native.ref}
            role="separator"
            aria-label="Right panel width"
            {...tooltip(
              "Right panel width - drag or use the arrow keys to resize it.",
            )}
            aria-orientation="vertical"
            tabindex={props.ready ? 0 : -1}
            aria-valuemin={bounds.min}
            aria-valuemax={bounds.max}
            aria-valuenow={width()}
            {...native.attributes}
          />
        </Show>
      }
    />
  );
}
