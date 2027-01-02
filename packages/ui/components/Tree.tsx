// SPDX-License-Identifier: LGPL-3.0-only
import "./Tree.css" with { type: "text" };
import "./StatusLight.css" with { type: "text" };
import { nativeAttributes } from "./native-attributes.ts";
import { laneStates, type TreeLaneStates } from "@otk/client";
import {
  createContext,
  createMemo,
  type Element,
  For,
  Show,
  useContext,
} from "solid-js";
import ContentSlot from "./ContentSlot.tsx";
import {
  type DisclosureTriggerSlots,
  TreeTriggerContext,
} from "./Disclosure.tsx";

const toggleSlots: DisclosureTriggerSlots = {
  triggerClass: "otk-tree-toggle",
  glyphSlotClass: "otk-tree-toggle-glyph",
  leadSlotClass: "otk-tree-toggle-lead",
  captionSlotClass: "otk-tree-toggle-caption",
};
const spanningSlots: DisclosureTriggerSlots = {
  triggerClass: "otk-tree-trigger",
  glyphSlotClass: "otk-tree-trigger-glyph",
  leadSlotClass: "otk-tree-trigger-lead",
  captionSlotClass: "otk-tree-trigger-caption",
  compactGlyphSlotClass: "otk-tree-compact-glyph",
  compactMetaSlotClass: "otk-tree-compact-meta",
};

type LaneTopology = { path: readonly boolean[]; outgoing: boolean };
const TreeLanesContext = createContext<LaneTopology | null>(null);
type Trigger = {
  variant: "cell" | "span" | "full";
  element: () => Element;
  /** A static label can borrow the same tracks without cutting the rail. */
  hasBox?: () => boolean;
};

type Frame = (
  slots: { class: string; children: Element },
) => Element;

function TreeLanes(props: {
  states: TreeLaneStates;
  origin?: "lamp" | "box";
  trigger: boolean;
  branch?: "open" | "closed";
  gap?: boolean;
  node?: () => Element;
  frame?: Frame;
  children?: Element;
}): Element {
  const slots = () => (
    <>
      <span
        class={`otk-tree-node-lane is-${props.states.node}`}
        data-lane-segment=""
      >
        <span class="otk-tree-node-line">
          <Show when={props.node}>
            <span class="otk-tree-slot otk-tree-node-slot">
              <ContentSlot content={props.node} />
            </span>
          </Show>
          <span
            class="otk-tree-stem-paint"
            data-lane-paint=""
            aria-hidden="true"
          />
        </span>
        <span
          class="otk-tree-lane-extension"
          data-lane-paint=""
          aria-hidden="true"
        />
      </span>
      {props.children}
    </>
  );
  return (
    <>
      <span class="otk-tree-lanes" aria-hidden="true">
        <For each={props.states.ancestors}>
          {(state) => (
            <span class={`otk-tree-lane is-${state}`} data-lane-segment="">
              <span class="otk-tree-through-paint" data-lane-paint="" />
              <Show when={props.origin === "box"}>
                <span class="otk-tree-junction-line">
                  <span class="otk-tree-upper" data-lane-paint="" />
                  <span class="otk-tree-lower" data-lane-paint="" />
                  <span class="otk-tree-connector" />
                </span>
                <span class="otk-tree-lane-extension" data-lane-paint="" />
              </Show>
            </span>
          )}
        </For>
      </span>
      <span
        class={[
          "otk-tree-junction",
          `is-${
            props.gap
              ? props.states.junction === "tee" ? "through" : "none"
              : props.states.junction
          }`,
          {
            "has-trigger": props.trigger,
            "has-branch": !!props.branch,
            "is-branch-open": props.branch === "open",
          },
        ]}
        data-lane-segment=""
        aria-hidden="true"
      >
        <span class="otk-tree-junction-line">
          <span class="otk-tree-upper" data-lane-paint="" />
          <span class="otk-tree-lower" data-lane-paint="" />
          <span class="otk-tree-connector" />
        </span>
        <span class="otk-tree-lane-extension" data-lane-paint="" />
        <span class="otk-tree-through-paint" data-lane-paint="" />
      </span>
      <Show when={props.branch === "open" && props.origin !== "box"}>
        <span
          class="otk-tree-branch-turn"
          aria-hidden="true"
          data-lane-paint=""
        />
      </Show>
      <ContentSlot
        content={() =>
          props.frame
            ? props.frame({
              class: "otk-tree-frame",
              children: slots(),
            })
            : <div class="otk-tree-frame">{slots()}</div>}
      />
    </>
  );
}

/** A program heading borrows the same box axis and lower-half stem. */
export function TreeStem(): Element {
  return (
    <span class="otk-tree-lanes otk-tree-heading-stem" aria-hidden="true">
      <span class="otk-tree-stem-paint" data-lane-paint="" />
    </span>
  );
}

/** Supplies topology, never disclosure state. Safe across virtual row mounts. */
export function TreeItem(props: {
  last: boolean;
  outgoing?: boolean;
  connected?: boolean;
  children: Element;
}): Element {
  const parent = useContext(TreeLanesContext);
  const outgoing = () => props.outgoing ?? parent?.outgoing ?? false;
  const value = {
    get outgoing() {
      return outgoing();
    },
    get path() {
      return !parent || props.connected === false ||
          parent.outgoing !== outgoing()
        ? []
        : [...parent.path, !props.last];
    },
  };
  return <TreeLanesContext value={value}>{props.children}</TreeLanesContext>;
}

/** One in-flow grid owns the junction, child axis and ancestor continuation.
 * Open state and all actions are borrowed from the caller's existing owner. */
export function TreeNode(props: {
  layout?: "map";
  class?: string;
  ref?(element: HTMLElement): void;
  bodyVisible?: boolean;
  trigger?: Trigger;
  /** Topology of the outgoing branch, not the fold's state port. */
  branch?: "open" | "closed";
  outgoing?: boolean;
  compact?: boolean;
  selected?: boolean;
  surface?: "content" | "row";
  origin?: "lamp" | "box";
  heading?:
    & import("@solidjs/web").ComponentProps<"div">
    & Partial<Record<`data-${string}`, string>>;
  /** Virtual row topology: ancestor continuation flags, then this row's flag.
   * A root has an empty path. A flat row never renders a nested body. */
  path?: readonly boolean[];
  /** Reserve the artwork lane even when aligning a content-only row. */
  alignLabel?: boolean;
  /** Semantic artwork and optional surface. Tree owns their tracks. */
  node?(): Element;
  frame?: Frame;
  header?(connected: boolean): Element;
  trail?(): Element;
  detail?(): Element;
  feedback?(): Element;
  /** Feedback with its own leading control may borrow the artwork track. */
  feedbackGutter?: boolean;
  regionRole?: "group";
  body?(): Element;
  /** A stateful child can keep its own ARIA region mounted while closed. */
  region?(): Element;
}): Element {
  const topology = useContext(TreeLanesContext);
  const outgoing = () => props.outgoing ?? topology?.outgoing ?? false;
  const path = () =>
    props.path ??
      (topology?.outgoing === outgoing() ? topology.path : []);
  const connected = () => path().length > 0;
  const visible = () =>
    props.path === undefined && !!(props.body || props.region) &&
    (props.bodyVisible ?? true);
  const region = {
    get path() {
      return path();
    },
    get outgoing() {
      return outgoing();
    },
  };
  const spanning = () =>
    props.trigger?.variant === "span" || props.trigger?.variant === "full";
  const hasBox = () => !!props.trigger && (props.trigger.hasBox?.() ?? true);
  const branch = () =>
    props.branch ??
      (props.path === undefined && props.region && hasBox()
        ? visible() ? "open" : "closed"
        : undefined);
  const lanes = createMemo(() =>
    laneStates(path(), {
      connected: connected(),
      art: !!props.node || spanning(),
      // Open fold branches start at the box. A static body or a closed
      // group's independent breakouts still start at the artwork lane.
      stem: props.origin === "box"
        ? branch() === "open"
        : props.path === undefined
        ? branch() !== "open" && visible()
        : props.branch === "open",
    }, props.origin)
  );
  const selection = () => (
    <Show when={props.selected !== undefined}>
      <span class="otk-tree-selection" aria-hidden="true">
        <span class="otk-tree-selection-mark" />
      </span>
    </Show>
  );
  const trigger = () => (
    <Show when={props.trigger}>
      {(trigger) => (
        <Show
          when={spanning()}
          fallback={
            <Show when={trigger().hasBox?.() ?? true}>
              <span
                class="otk-tree-slot otk-tree-trigger-slot"
                data-no-reorder=""
              >
                <TreeTriggerContext value={toggleSlots}>
                  <ContentSlot content={trigger().element} />
                </TreeTriggerContext>
              </span>
            </Show>
          }
        >
          <TreeTriggerContext value={spanningSlots}>
            <ContentSlot content={trigger().element} />
          </TreeTriggerContext>
        </Show>
      )}
    </Show>
  );
  const label = () => (
    <Show when={!spanning()}>
      <div class="otk-tree-slot otk-tree-label">
        <TreeLanesContext value={null}>
          <ContentSlot content={() => props.header?.(connected())} />
        </TreeLanesContext>
      </div>
    </Show>
  );
  const heading = nativeAttributes(() => props.heading ?? {}, ["class"]);
  return (
    <section
      ref={(element) => props.ref?.(element)}
      class={["otk-tree-node", props.class, {
        "is-flat": props.path !== undefined,
        "is-connected": connected(),
        "is-last": !path().at(-1),
        "is-outgoing": outgoing(),
        "has-body": visible(),
        "is-compact": props.compact,
        "has-selection-slot": props.selected !== undefined,
        "has-selection": props.selected,
        "is-map": props.layout === "map",
      }]}
      data-tree-node=""
      data-depth={path().length}
    >
      <div
        {...heading.attributes}
        ref={(element) => {
          heading.ref(element);
          if (typeof props.heading?.ref === "function") {
            props.heading.ref(
              element,
            );
          }
        }}
        class={["otk-tree-heading otk-tree-row", props.heading?.class, {
          "has-node": !!props.node || spanning(),
          "is-outgoing": outgoing(),
          "is-compact": props.compact,
          "align-label": props.alignLabel,
          "has-span-trigger": spanning(),
          "has-full-trigger": props.trigger?.variant === "full",
          "has-feedback-gutter": props.feedbackGutter,
          "has-row-surface": props.surface === "row",
          "is-box-origin": props.origin === "box",
          "is-connected": connected(),
        }]}
        data-tree-depth={path().length}
      >
        {selection()}
        {trigger()}
        <TreeLanes
          states={lanes()}
          origin={props.origin}
          branch={branch()}
          trigger={hasBox()}
          node={props.node}
          frame={props.frame}
        >
          {label()}
          <Show when={props.trail}>
            <div class="otk-tree-slot otk-tree-trail-slot">
              <ContentSlot content={props.trail} />
            </div>
          </Show>
          <Show when={props.detail}>
            <div class="otk-tree-slot otk-tree-detail-slot">
              <ContentSlot content={props.detail} />
            </div>
          </Show>
          <Show when={props.feedback}>
            <div class="otk-tree-slot otk-tree-feedback-slot">
              <ContentSlot content={props.feedback} />
            </div>
          </Show>
        </TreeLanes>
      </div>
      <Show when={props.path === undefined && (props.region || visible())}>
        <div class="otk-tree-region" role={props.regionRole}>
          <TreeLanesContext value={region}>
            <ContentSlot content={props.region ?? props.body} />
          </TreeLanesContext>
        </div>
      </Show>
      <Show when={props.path === undefined}>
        <div
          class={["otk-tree-row is-gap", { "is-outgoing": outgoing() }]}
          data-tree-depth={path().length}
          aria-hidden="true"
        >
          <TreeLanes
            states={{ ...lanes(), node: "empty" }}
            origin={props.origin}
            trigger={false}
            gap
          />
        </div>
      </Show>
    </section>
  );
}
