// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, For, Match, Show, Switch } from "solid-js";
import type { ComponentProps } from "@solidjs/web";
import {
  type DisclosureKind,
  type DisclosureState,
  META_SEPARATOR,
  metaParts,
  type TimeText as Time,
  type TokenCount,
} from "@otk/client";
import TimeText from "./TimeText.tsx";
import UsageTokenCount from "./UsageTokenCount.tsx";
import { TreeNode } from "./Tree.tsx";
import { BoundDisclosure } from "./Disclosure.tsx";
import { MetaItem } from "./MetaRow.tsx";
import { metaTextString, metaTextTime, metaTextToken } from "./meta-text.ts";
import { nativeAttributes } from "./native-attributes.ts";
import "./ChromeMeta.css" with { type: "text" };

/** A metadata sentence is one text flow, not spaced flex-item separators. */
export { metaList } from "@otk/client";

/** The same metadata flow, with structured values rendered by their presenter. */
export function MetaText(
  props: { items: readonly (string | Time | TokenCount | undefined | false)[] },
): Element {
  return (
    <For each={metaParts(props.items)} keyed={false}>
      {(item, index) => (
        <>
          {index ? META_SEPARATOR : ""}
          <Switch>
            <Match when={metaTextString(item())}>
              {(value) => <>{value()}</>}
            </Match>
            <Match when={metaTextToken(item())}>
              {(count) => <UsageTokenCount count={count()} reserveLabelSpace />}
            </Match>
            <Match when={metaTextTime(item())}>
              {(value) => <TimeText time={value()} />}
            </Match>
          </Switch>
        </>
      )}
    </For>
  );
}

export {
  type MetaControl,
  MetaItem,
  MetaRow,
  type MetaRowItem,
} from "./MetaRow.tsx";

export default function ChromeMeta(
  props: Omit<ComponentProps<"span">, "class"> & {
    class?: string;
    truncate?: boolean;
  },
): Element {
  const native = nativeAttributes(() => props, [
    "class",
    "children",
    "truncate",
  ]);
  return (
    <span
      ref={[props.ref, native.ref]}
      {...native.attributes}
      class={["otk-chrome-meta", props.class, {
        "is-truncated": props.truncate,
      }]}
    >
      {props.children}
    </span>
  );
}

/** Section headers share the tree's disclosure and one label/meta row. */
export function SectionHeader(props: {
  label: string;
  description?: string;
  tooltip?: string;
  count?: number;
  kind: DisclosureKind;
  binding: DisclosureState | undefined;
  class?: string;
  headerClass?: string;
  metaClass?: string;
  compact?: boolean;
  sidebar?: boolean;
  path?: readonly boolean[];
  origin?: "lamp" | "box";
  surface?: "content" | "row";
  hasChildren?: boolean;
  controls?: string;
  leading?(): Element;
  sidebarMeta?(): Element;
  data?: { "data-rollup"?: string; "data-unseen-count"?: number | null };
  triggerRef?(element: HTMLButtonElement): void;
  focusHome?(): void;
  feedback?(): Element;
}): Element {
  const description = () =>
    props.description ??
      (props.count === undefined
        ? props.label
        : `${props.label}, ${props.count}`);
  const help = () =>
    props.tooltip ??
      `${props.label} - ${props.binding?.open() ? "hide" : "show"} these rows.`;
  const eligible = () => props.hasChildren ?? true;
  return (
    <BoundDisclosure
      kind={props.kind}
      binding={props.binding}
      flat={!props.controls}
      controls={props.controls}
      variant={props.compact ? "compact" : "label"}
      class={["otk-section-header", props.headerClass].filter(Boolean).join(
        " ",
      )}
      hasContent={eligible}
      label={props.label}
      accessibleLabel={description()}
      tooltip={help()}
      data={props.data}
      triggerRef={props.triggerRef}
      focusHome={props.focusHome}
      lead={props.leading}
      compactMeta={props.compact ? props.leading : undefined}
      labelContent={() => (
        <span class="otk-control-label" data-row-title="">{props.label}</span>
      )}
      meta={() => (
        <>
          <Show when={props.count !== undefined}>
            <MetaItem rank={1}>
              <ChromeMeta class={props.metaClass}>{props.count}</ChromeMeta>
            </MetaItem>
          </Show>
          {props.sidebarMeta?.()}
        </>
      )}
      layout={({ trigger, open, frame }) => (
        <TreeNode
          compact={props.compact}
          path={props.path}
          origin={props.origin}
          surface={props.surface}
          selected={props.sidebar && props.surface !== "row"
            ? false
            : undefined}
          class={[
            "otk-section-tree",
            props.sidebar ? "otk-sidebar-tree" : "",
            props.class,
          ].filter(Boolean).join(" ")}
          branch={eligible() ? open() ? "open" : "closed" : undefined}
          trigger={{ variant: "span", element: trigger, hasBox: eligible }}
          ref={frame}
          feedback={props.feedback}
        />
      )}
    />
  );
}
