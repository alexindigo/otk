// SPDX-License-Identifier: LGPL-3.0-only
import "./SectionLabel.css" with { type: "text" };
import "./Tree.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import type { ProjectStatus } from "@otk/protocol";
import AutoMark from "./AutoMark.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import { BoundDisclosure } from "./Disclosure.tsx";
import type { DisclosureState } from "@otk/client";
import { unsettled, type UnsettledPaint } from "./Unsettled.tsx";

export const OTHER_PROGRAM = "Other";

/** A sidebar section separator. The caller supplies disclosure and rollup. */
export default function SectionLabel(props: {
  id?: string;
  programKey?: string;
  label: string;
  description?: string;
  binding?: DisclosureState;
  hasContent?: boolean;
  compact: boolean;
  controls?: string;
  status: ProjectStatus;
  light?(): Element;
  auto?: boolean;
  control?: Element;
  editor?: Element;
  ref?(element: HTMLDivElement): void;
  buttonRef?(element: HTMLButtonElement): void;
  reorder?: ReturnType<
    ReturnType<typeof import("./row-reorder.ts").createRowReorder>["handlers"]
  >;
  lift?: boolean;
  deferTouchMenu?: boolean;
  dropTarget?: boolean;
  unsettled?: UnsettledPaint;
}) {
  const open = () => !!props.binding?.open();
  const native = nativeAttributes(() => props.reorder ?? {});
  const paint = () => unsettled(props.unsettled);
  return (
    <div
      ref={(element) => {
        native.ref(element);
        props.ref?.(element);
      }}
      {...native.attributes}
      class={["otk-section-label", paint()?.class, {
        "is-compact": props.compact,
        "is-lifted": props.lift,
        "otk-surface-lifted": props.lift,
        "is-drop-target": props.dropTarget,
      }]}
      aria-busy={paint()?.["aria-busy"]}
      style={paint()?.style}
      data-program={props.id}
      data-program-key={props.programKey}
      data-defer-touch-menu={props.deferTouchMenu ? "" : undefined}
      data-rollup={props.id && !open() ? props.status : undefined}
      hidden={props.compact && !props.hasContent}
    >
      <Show
        when={props.editor}
        fallback={
          <>
            <BoundDisclosure
              kind="program"
              binding={props.binding}
              hasContent={() => !!props.hasContent}
              variant={props.compact ? "compact" : "label"}
              triggerRef={props.buttonRef}
              class="otk-section-toggle"
              controls={props.controls}
              flat={!props.controls}
              label={props.label}
              accessibleLabel={props.description ?? props.label}
              labelContent={() => (
                <>
                  <span class="otk-section-name otk-control-label">
                    {props.label}
                  </span>
                  <AutoMark
                    active={!!props.auto}
                    label="Grouped by GitHub owner"
                  />
                </>
              )}
              meta={() => !open() ? props.light?.() : undefined}
              compactMeta={() =>
                props.compact && !open() ? props.light?.() : undefined}
            />
            <Show when={props.control}>
              <span class="otk-section-control" data-no-reorder>
                {props.control}
              </span>
            </Show>
          </>
        }
      >
        <span class="otk-section-edit-icon" aria-hidden="true" />
        <div class="otk-section-edit">{props.editor}</div>
      </Show>
    </div>
  );
}
