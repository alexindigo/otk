// SPDX-License-Identifier: LGPL-3.0-only
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  type Element,
  For,
  onCleanup,
  onSettled,
  Show,
  useContext,
} from "solid-js";
import ContentSlot from "./ContentSlot.tsx";
import { hasLayoutBox } from "../keyboard/focus.ts";
import {
  createMetaRowRegistry,
  fitMetaFrames,
  metaItemCanCompact,
  metaRowElements,
  type MetaRowRegistry,
  type MetaRowSettledSnapshot,
  metaRowSettledUnchanged,
  orderedMetaFrames,
  unownedMetaWidths,
} from "./meta-row-fit.ts";
import "./ChromeMeta.css" with { type: "text" };

export interface MetaControl {
  key: string;
  measure(): Element;
  render(): Element;
}

export interface MetaRowItem {
  key: string;
  rank: number;
  required?: boolean;
  compactInPlace?: boolean;
  class?: string;
  title?: string;
  "aria-label"?: string;
  compact?(): Element;
  render(): Element;
}

export const MetaRowRegistryContext = createContext<MetaRowRegistry | null>(
  null,
);

/** One whole fact. Higher ranks yield first. */
export function MetaItem(props: {
  /** Omit to keep the fact's visual-index-plus-one yield priority. */
  rank?: number;
  class?: string;
  compact?: Element;
  /** This item has a compact label inside the same focusable control. */
  compactInPlace?: boolean;
  /** Compact when necessary, but never remove this affordance. */
  required?: boolean;
  children: Element;
  title?: string;
  "aria-label"?: string;
}): Element {
  const registry = useContext(MetaRowRegistryContext);
  let unregister: (() => void) | undefined;
  onCleanup(() => unregister?.());
  createEffect(
    () => [props.rank, props.required, props.compact, props.compactInPlace],
    () => registry?.notify(),
  );
  return (
    <span
      ref={(element) => {
        unregister?.();
        unregister = registry?.register({
          element,
          rank: () => props.rank,
          required: () => !!props.required,
          canCompact: () =>
            metaItemCanCompact(props.compactInPlace, props.compact),
        });
      }}
      class={["otk-meta-item", props.class]}
      data-meta-rank={props.rank}
      data-meta-required={props.required ? "" : undefined}
      data-meta-compact={props.compactInPlace ? "" : undefined}
      title={props.title}
      aria-label={props["aria-label"]}
    >
      <span class="otk-meta-full">{props.children}</span>
      <Show when={props.compact}>
        <span class="otk-meta-compact" aria-hidden="true">{props.compact}</span>
      </Show>
    </span>
  );
}

/** One metadata track. Text yields first; optional controls fit only as wholes. */
export function MetaRow(
  props: {
    children?: Element;
    items?: readonly MetaRowItem[];
    class?: string;
    controls?: readonly MetaControl[];
    whole?: boolean;
    intrinsic?: boolean;
    /** Give the leading item a separate line before discarding metadata. */
    reflowLead?: boolean;
  },
): Element {
  let root!: HTMLSpanElement, primary!: HTMLSpanElement;
  let updateItems: (() => void) | undefined;
  const registry = createMetaRowRegistry(() => updateItems?.());
  const frames = new Map<string, HTMLSpanElement>();
  const [visible, setVisible] = createSignal<readonly string[]>([]);
  let observer: ResizeObserver | undefined;
  const fit = () => {
    if (!primary) return;
    const gap = parseFloat(getComputedStyle(root).columnGap) || 0;
    primary.classList.add("is-measuring-minimum");
    const minimum = primary.getBoundingClientRect().width;
    primary.classList.remove("is-measuring-minimum");
    let available = root.clientWidth - minimum;
    const next: string[] = [];
    for (const control of props.controls ?? []) {
      const width = frames.get(control.key)?.getBoundingClientRect().width ??
        Infinity;
      if (width + gap > available) break;
      available -= width + gap;
      next.push(control.key);
    }
    setVisible((old) => old.join("\0") === next.join("\0") ? old : next);
  };
  const controls = createMemo(() => props.controls ?? []);
  onSettled(() => {
    if (props.whole) {
      const items = new Set<HTMLElement>();
      let settled: MetaRowSettledSnapshot | undefined;
      let settledChildren: readonly HTMLElement[] = [];
      const fitItems = (fromResize = false) => {
        // An ancestor can hide this whole row (for example a folded footer).
        // Keep its intrinsic contribution ready for the next visible layout.
        if (!hasLayoutBox(root)) {
          settled = undefined;
          settledChildren = [];
          return;
        }
        const gap = parseFloat(getComputedStyle(root).columnGap) || 0;
        const registered = orderedMetaFrames(root, registry.frames);
        const fixedWidths = unownedMetaWidths(root, registered);
        const children = registered.map((frame) => frame.element);
        const currentAvailable = root.getBoundingClientRect().width;
        if (
          fromResize && settled &&
          settledChildren.length === children.length &&
          settledChildren.every((item, index) => item === children[index])
        ) {
          const current: MetaRowSettledSnapshot = {
            available: currentAvailable,
            gap,
            fixedWidths,
            children: children.map((item) => ({
              width: item.hidden ? 0 : item.getBoundingClientRect().width,
              hidden: Boolean(item.hidden),
              compact: item.classList.contains("is-compact"),
              ownLine: item.classList.contains("is-own-line"),
            })),
          };
          if (metaRowSettledUnchanged(settled, current)) return;
        }
        settled = fitMetaFrames(registered, {
          available: () => root.getBoundingClientRect().width,
          gap,
          fixedWidths,
          reflowLead: props.reflowLead,
          intrinsic: props.intrinsic
            ? (width) => {
              const intrinsic = `${width}px`;
              if (
                root.style.getPropertyValue("--meta-intrinsic") !== intrinsic
              ) {
                root.style.setProperty("--meta-intrinsic", intrinsic);
              }
            }
            : undefined,
        });
        settledChildren = children;
      };
      const onResize = () => fitItems(true);
      const resize = new ResizeObserver(onResize);
      const update = () => {
        // Unowned siblings are observed read-only so width changes refit the row.
        const attached = new Set(metaRowElements(root));
        for (const item of items) {
          if (!attached.has(item)) {
            resize.unobserve(item);
            items.delete(item);
          }
        }
        for (const item of attached) {
          if (items.has(item)) continue;
          items.add(item);
          resize.observe(item);
        }
        fitItems();
      };
      const mutation = new MutationObserver(update);
      resize.observe(root);
      mutation.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      updateItems = update;
      update();
      return () => {
        updateItems = undefined;
        resize.disconnect();
        mutation.disconnect();
      };
    }
    if (!props.controls) return;
    observer = new ResizeObserver(fit);
    observer.observe(root);
    observer.observe(primary);
    for (const frame of frames.values()) observer.observe(frame);
    let active = true;
    void document.fonts.ready.then(() => {
      if (active) fit();
    });
    fit();
    return () => {
      active = false;
      observer?.disconnect();
    };
  });
  const content = () => (
    <MetaRowRegistryContext value={registry}>
      {props.children}
      <For each={props.items ?? []} keyed={(item) => item.key}>
        {(item) => (
          <MetaItem
            rank={item().rank}
            required={item().required}
            compactInPlace={item().compactInPlace}
            class={item().class}
            title={item().title}
            aria-label={item()["aria-label"]}
            compact={item().compact
              ? <ContentSlot content={item().compact} />
              : undefined}
          >
            <ContentSlot content={item().render} />
          </MetaItem>
        )}
      </For>
    </MetaRowRegistryContext>
  );
  return (
    <span
      ref={(element) => root = element}
      class={["otk-meta-row", props.class, {
        "has-controls": props.controls !== undefined,
        "fits-whole-items": props.whole,
        "has-intrinsic": props.intrinsic,
        "reflows-lead": props.reflowLead,
      }]}
    >
      <Show when={props.controls} fallback={content()}>
        <span class="otk-meta-fit">
          <span class="otk-meta-primary" ref={(element) => primary = element}>
            {content()}
          </span>
          <For each={controls()} keyed={(item) => item.key}>
            {(item) => (
              <span
                class="otk-meta-control"
                hidden={!visible().includes(item().key)}
                inert={!visible().includes(item().key)}
              >
                <ContentSlot content={() => item().render()} />
              </span>
            )}
          </For>
        </span>
        <span class="otk-meta-measure" aria-hidden="true" inert>
          <For each={controls()} keyed={(item) => item.key}>
            {(item) => {
              const key = item().key;
              let frame: HTMLSpanElement;
              onCleanup(() => {
                if (frame) observer?.unobserve(frame);
                frames.delete(key);
              });
              return (
                <span
                  ref={(element) => {
                    frame = element;
                    frames.set(key, element);
                    observer?.observe(element);
                  }}
                >
                  <ContentSlot content={() => item().measure()} />
                </span>
              );
            }}
          </For>
        </span>
      </Show>
    </span>
  );
}

/** Quiet product-owned chrome metadata, shared with the project's visit clock. */
