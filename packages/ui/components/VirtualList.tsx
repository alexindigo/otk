// SPDX-License-Identifier: LGPL-3.0-only
import { afterFocusLayout, focusControl } from "../keyboard/focus.ts";
import { editableContent } from "../keyboard/ownership.ts";
import "./VirtualList.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import ContentSlot from "./ContentSlot.tsx";
import { isCancellation, type TranscriptPaintWitness } from "@otk/protocol";
import { intersectsViewport } from "./transcript-paint.ts";
import { retainMountedRows } from "./virtual-list-lifetime.ts";
import {
  createWindow,
  reconcileKeyed,
  type WindowAnchor,
  type WindowLayout,
  windowLayout,
} from "@otk/client";
import {
  acquireViewport,
  type ViewportNavigation,
  type ViewportPosition,
  type ViewportRevealRequest,
} from "./viewport.ts";
import { nativeAttributes } from "./native-attributes.ts";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  type Element,
  flush,
  For,
  mapArray,
  onCleanup,
  onSettled,
  Show,
  untrack,
  useContext,
} from "solid-js";

export interface VirtualListControl {
  restore(anchor: WindowAnchor): Promise<void>;
  reveal(
    key: string,
    options?: Omit<ViewportNavigation, "align"> & {
      align?: "center" | "nearest";
      focus?: () => void;
    },
  ): Promise<void>;
  anchor(): WindowAnchor | undefined;
  paint?(): {
    intersects: boolean;
    virtualRange: NonNullable<TranscriptPaintWitness["virtualRange"]>;
  };
}
export const LIST_OVERSCAN = 5;
export const windowPath = (scope: string, parent = "") =>
  `${parent}/${encodeURIComponent(scope)}`;
interface WindowContext {
  element(): HTMLElement | undefined;
  materialized(): boolean;
  intrinsic(): boolean;
  path: string;
  measurements(path: string): Map<string, number>;
  materializers: Set<() => boolean>;
  hold?(): () => void;
  pin?(): () => void;
}
const Viewport = createContext<WindowContext | null>(null);
/** Reuse the enclosing viewport; nested windows never make nested scroll boxes. */
export function useVirtualViewport() {
  return useContext(Viewport);
}
/** Content borrows a viewport when supplied, remaining reusable in normal flow. */
export function ContentWindow<T>(props: {
  items: readonly T[];
  key(value: T): string;
  label: string;
  scope?: string;
  measurementKey?(value: T): string;
  intrinsic?: boolean;
  role?: "content" | "segment" | "line" | "metadata";
  control?(control: VirtualListControl): void;
  render(value: () => T): Element;
}) {
  const viewport = useContext(Viewport);
  const indexed = createMemo(() =>
    new Map(props.items.map((value) => [props.key(value), value]))
  );
  const keys = createMemo((previous?: readonly string[]) =>
    reconcileKeyed(previous, [...indexed().keys()], (key) => key)
  );
  return (
    <Show
      when={viewport}
      fallback={
        <For each={props.items} keyed={props.key}>
          {(value) => <ContentSlot content={() => props.render(value)} />}
        </For>
      }
    >
      <VirtualList
        keys={keys()}
        label={props.label}
        scope={props.scope}
        intrinsic={props.intrinsic}
        samples={[{
          role: "content",
          class: `otk-window-${props.role ?? "content"}-estimate`,
        }]}
        role={() => "content"}
        overscan={0}
        retainExcluded={false}
        control={props.control}
        measurementKey={props.measurementKey
          ? (key) => {
            const value = indexed().get(key);
            return value === undefined ? key : props.measurementKey!(value);
          }
          : undefined}
        render={(key) => (
          <Show when={indexed().get(key)}>
            {(value) => <ContentSlot content={() => props.render(value)} />}
          </Show>
        )}
      />
    </Show>
  );
}
/** Read-only native coordinates for the measured window, in physical pixels. */
const windowGeometry = {
  bounds(element: HTMLElement) {
    return element.getBoundingClientRect();
  },
  position(element: HTMLElement) {
    return element.scrollTop;
  },
  inset(element: HTMLElement) {
    return element.clientTop;
  },
  height(element: HTMLElement) {
    return element.clientHeight;
  },
};

function windowMetrics(root: HTMLElement, width: number): string {
  return `${getComputedStyle(root).fontSize}:${width}`;
}

/** Measured identity geometry, shared by lists, transcripts and part collections. */
export default function VirtualList(props: {
  id?: string;
  listRole?: "list" | "listbox";
  activeDescendant?: string;
  focusTarget?(element: HTMLElement): void;
  keys: readonly string[];
  label: string;
  scope?: string;
  class?: string;
  frameClass?: string;
  samples?: readonly { role: string; class: string }[];
  role?(key: string): string;
  estimate?: number;
  retainExcluded?: boolean;
  measurements?(path: string): Map<string, number>;
  measurementKey?(key: string): string;
  anchorable?(key: string): boolean;
  livePrompt?(key: string): boolean;
  openingReady?: boolean;
  intrinsic?: boolean;
  overscan?: number;
  viewport?(): HTMLElement | undefined;
  render(key: string): Element;
  itemAttributes?(key: string): Record<string, unknown>;
  pinned?: readonly string[];
  position?: { scrollTop: number; anchor?: WindowAnchor };
  onPosition?(position: { scrollTop: number; anchor?: WindowAnchor }): void;
  onRange?(keys: readonly string[]): void;
  onPaintChange?(): void;
  onPins?(keys: readonly string[]): (() => void) | void;
  control?(control: VirtualListControl): void;
}): Element {
  const parent = useContext(Viewport);
  const intrinsic = () => props.intrinsic ?? parent?.intrinsic() ?? false;
  const initialPosition = untrack(() =>
    props.position &&
    ({ scrollTop: props.position.scrollTop, anchor: props.position.anchor })
  );
  let restoring = !!initialPosition;
  const borrowed = !!props.viewport || !!parent;
  const materializers = parent?.materializers ?? new Set<() => boolean>();
  const windows = new Map<string, Map<string, number>>();
  const measurements = props.measurements ?? parent?.measurements ??
    ((path: string) => {
      let sizes = windows.get(path);
      if (!sizes) {
        sizes = new Map();
        windows.set(path, sizes);
      }
      return sizes;
    });
  const path = windowPath(props.scope ?? props.label, parent?.path);
  // Retained numeric sizes are valid only under the metrics that produced them.
  // This also fences caches borrowed after an unmounted window changes scale.
  let metrics = windowMetrics(
    document.documentElement,
    props.viewport?.()?.clientWidth ?? parent?.element()?.clientWidth ?? 0,
  );
  const model = createWindow(
    measurements(path),
    (key) => `${metrics}:${props.measurementKey?.(key) ?? key}`,
    measurements(`${path}/inline`),
  );
  const [top, setTop] = createSignal(0), [height, setHeight] = createSignal(0);
  let tailDemand: { local: number; viewportHeight: number } | undefined;
  let projectedTop: number | undefined, retainingFootprint = false;
  const [footprintRevision, refreshFootprint] = createSignal(0);
  const dataKeys = createMemo(() => new Set(props.keys));
  const [version, setVersion] = createSignal(0),
    [ready, setReady] = createSignal(false);
  const [focus, setFocus] = createSignal<string>(),
    [contexts, setContexts] = createSignal<string[]>([]);
  const contextLeases = new Map<string, number>();
  const [selected, setSelected] = createSignal<string[]>([]),
    [reveals, setReveals] = createSignal<string[]>([]);
  const [pinRevision, setPinRevision] = createSignal(0);
  const [insertionPins, setInsertionPins] = createSignal<readonly string[]>([]);
  const [reflow, setReflow] = createSignal<string[]>([]);
  const renewFootprint = (keys: readonly string[]) => {
    const included = new Set(props.keys);
    setReflow((pending) =>
      [...new Set([...pending, ...keys])].filter((key) => included.has(key))
    );
  };
  const attachmentLeases = new Map<string, number>();
  const [all, setAll] = createSignal<readonly string[]>();
  const materialized = () => !!all() || !!parent?.materialized();
  const estimates = new Map<string, number>(),
    elements = new Map<string, HTMLElement>();
  const samples = new Map<string, HTMLElement>();
  let container!: HTMLDivElement, observer: ResizeObserver | undefined;
  let currentKeys: readonly string[] | undefined, disposed = false;
  // In-flight browser paint waits are strictly local to this measured window.
  const frameWaits = new Map<number, () => void>();
  const frame = () =>
    new Promise<void>((resolve) => {
      const id = requestAnimationFrame(() => {
        frameWaits.delete(id);
        resolve();
      });
      frameWaits.set(id, resolve);
    });
  let positionOwner: ViewportPosition | undefined;
  const measuring = new Map<string, number>();
  let cancelMeasurement: (() => void) | undefined;
  let metricsDirty = false;
  let releaseParentMeasurement = parent?.hold?.();
  let releaseGeometryMeasurement: (() => void) | undefined;
  let selectingAll = false;
  const materializedReady = () =>
    !materialized() ||
    (ready() && (all() ?? props.keys).every((key) => elements.has(key)));
  materializers.add(materializedReady);
  const viewport = () => props.viewport?.() ?? parent?.element() ?? container;
  const rootOffset = (
    top: number,
    root: HTMLElement,
    rootTop = windowGeometry.bounds(root).top,
    border = windowGeometry.inset(root),
    scrollTop = windowGeometry.position(root),
  ) => top - rootTop + scrollTop - border;
  const origin = (root = viewport(), bounds?: DOMRect) =>
    borrowed
      ? rootOffset((bounds ?? windowGeometry.bounds(container)).top, root)
      : 0;
  const position = (root: HTMLElement, rootTop: number, border: number) => {
    const top = windowGeometry.position(root);
    return borrowed
      ? top - rootOffset(
        windowGeometry.bounds(container).top,
        root,
        rootTop,
        border,
        top,
      )
      : top;
  };
  const rowStart = (key: string) => {
    const element = elements.get(key);
    if (element?.isConnected) {
      return rootOffset(windowGeometry.bounds(element).top, viewport());
    }
    const offset = model.offset(key);
    return offset === undefined ? undefined : origin() + offset;
  };
  const matchesMeasuredRow = (key: string, height: number) => {
    const size = model.size(key);
    return height > 0 && size > 0 && model.measured(key) &&
      Math.abs(height - size) <= .01;
  };
  createEffect(
    () => props.openingReady,
    () => positionOwner?.reconcileAfterDOM(),
  );
  const anchorable = (key: string) => props.anchorable?.(key) !== false;
  const anchorDistance = (offset: number) => Math.max(0, -offset);
  const scanAnchor = (
    eligible: (key: string) => boolean,
    settling: boolean,
    start: number,
    height: number,
  ): WindowAnchor | undefined => {
    const end = start + height;
    let nearest: string | undefined, offset = 0, distance = Infinity;
    for (const [key, element] of elements) {
      if (
        !eligible(key) || !element.isConnected ||
        (!settling && measuring.has(key)) ||
        !model.measured(key)
      ) continue;
      const rect = windowGeometry.bounds(element);
      if (
        !rect.height || rect.bottom <= start || rect.top >= end ||
        Math.abs(rect.height - model.size(key)) > .01
      ) continue;
      const nextOffset = start - rect.top;
      const nextDistance = anchorDistance(nextOffset);
      if (nearest === undefined || nextDistance < distance) {
        nearest = key;
        offset = nextOffset;
        distance = nextDistance;
      }
    }
    return nearest === undefined ? undefined : { key: nearest, offset };
  };
  const logicalAnchor = (eligible = anchorable) => {
    const root = viewport();
    return scanAnchor(
      eligible,
      false,
      windowGeometry.bounds(root).top + windowGeometry.inset(root),
      windowGeometry.height(root),
    );
  };
  const transaction = (change: () => void) => {
    if (!positionOwner) return change();
    const owner = positionOwner;
    owner.transaction(() => {
      change();
      // Prefix updates and their keyed DOM must be one layout revision. Solid
      // drains synchronously at native measurement boundaries; inside an effect
      // its settled callback joins the already-running reconciliation instead.
      flush();
      onSettled(() => {
        if (!disposed) owner.reconcileAfterDOM();
      });
    });
  };
  const beginMeasurement = () => {
    releaseParentMeasurement ??= parent?.hold?.();
    releaseGeometryMeasurement ??= positionOwner?.hold();
  };
  const pin = (key: string) => {
    const count = attachmentLeases.get(key) ?? 0;
    attachmentLeases.set(key, count + 1);
    if (!count) setPinRevision((revision) => revision + 1);
    const releaseParent = parent?.pin?.();
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      const count = (attachmentLeases.get(key) ?? 1) - 1;
      if (count) attachmentLeases.set(key, count);
      else {
        attachmentLeases.delete(key);
        if (!disposed) setPinRevision((revision) => revision + 1);
      }
      releaseParent?.();
    };
  };
  const refresh = () => setVersion((v) => v + 1);
  function queueMeasurement() {
    // Mount can invalidate measurements before the window has joined its
    // viewport. Keep those invalidations queued in the window; onSettled
    // submits them to the owner instead of starting a private frame.
    if (disposed || cancelMeasurement || !positionOwner) return;
    const measure = () => {
      cancelMeasurement = undefined;
      if (disposed) return;
      // The shared owner drains all sibling DOM updates after measuring.
      {
        let metricsChanged = false;
        if (metricsDirty) {
          metricsDirty = false;
          const nextMetrics = windowMetrics(
            document.documentElement,
            viewport().clientWidth,
          );
          if (nextMetrics !== metrics) {
            metricsChanged = true;
            // Only a lane/font change revokes previously acquired extents.
            if (intrinsic()) {
              renewFootprint(
                (currentKeys ?? []).filter((key) => model.measured(key)),
              );
            }
            metrics = nextMetrics;
            for (const [role, element] of samples) {
              estimates.set(role, element.getBoundingClientRect().height);
            }
            if (currentKeys) {
              model.update(
                currentKeys,
                (key) =>
                  estimates.get(props.role?.(key) ?? "row") ?? props.estimate ??
                    1,
              );
              refresh();
            }
            changing();
          }
        }
        let changed = false,
          released = false,
          pending = !ready() || !currentKeys;
        const previousTotal = model.total();
        for (const [key, count] of measuring) {
          if (count > 0) continue;
          const element = elements.get(key);
          if (element?.isConnected) {
            const bounds = element.getBoundingClientRect();
            changed = model.measure(
              key,
              bounds.height,
              Math.max(bounds.width, element.scrollWidth),
            ) ||
              changed;
            measuring.delete(key);
            released = true;
          } else if (!props.keys.includes(key)) {
            measuring.delete(key);
            released = true;
          } else pending = true;
        }
        if (changed) {
          // Reconcile demand in the new prefix before publishing it to <For>.
          // The old numeric interval can now cut past a still-visible reply.
          if (tailDemand) {
            tailDemand.local += model.total() - previousTotal;
            fitDemand(tailDemand.local, tailDemand.viewportHeight);
          } else sync();
        }
        if (changed || released) refresh();
        if (
          reflow().length && !measuring.size &&
          reflow().every((key) => model.measured(key))
        ) setReflow([]);
        if (
          ready() && currentKeys && !measuring.size &&
          demand().visibleKeys.every((key) =>
            elements.has(key) && model.measured(key)
          )
        ) {
          const release = releaseParentMeasurement;
          releaseParentMeasurement = undefined;
          const releaseGeometry = releaseGeometryMeasurement;
          releaseGeometryMeasurement = undefined;
          release?.();
          releaseGeometry?.();
          released ||= !!(release || releaseGeometry);
        } else pending = true;
        if (pending) queueMeasurement();
        return changed || released || metricsChanged;
      }
    };
    cancelMeasurement = positionOwner.measure(measure, flush);
  }
  function holdMeasurement(key: string): () => void {
    beginMeasurement();
    measuring.set(key, (measuring.get(key) ?? 0) + 1);
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      if (!disposed) {
        const count = (measuring.get(key) ?? 1) - 1;
        measuring.set(key, count);
        queueMeasurement();
      }
    };
  }
  const changing = (keys: Iterable<string> = elements.keys()) => {
    beginMeasurement();
    for (const key of keys) {
      if (elements.has(key) && !measuring.has(key)) measuring.set(key, 0);
    }
    queueMeasurement();
  };
  if (props.measurementKey) {
    type Footprint = { key: string; token: string };
    const footprints = createMemo((previous?: readonly Footprint[]) =>
      reconcileKeyed(
        previous,
        props.keys.map((key) => ({
          key,
          token: props.measurementKey!(key),
        })),
        (record) => record.key,
      )
    );
    let previous = new Map<string, Footprint>();
    createEffect(footprints, (records) => {
      const changed = records.filter((record) => {
        const old = previous.get(record.key);
        return old !== undefined && old !== record;
      }).map(({ key }) => key);
      previous = new Map(records.map((record) => [record.key, record]));
      if (!changed.length || !currentKeys) return;
      transaction(() => {
        if (intrinsic()) renewFootprint(changed);
        // A previously empty row has nothing visible to replace. Let it
        // materialize at an estimate if its new footprint can contain content.
        let invalidated = false;
        for (const key of changed) {
          if (model.size(key) === 0) {
            invalidated = model.invalidate(key) || invalidated;
          }
        }
        if (invalidated) refresh();
        changing(changed);
      });
    });
  }
  const remember = () => {
    if (!currentKeys || restoring || disposed || !container.isConnected) return;
    props.onPosition?.(readPosition());
  };
  const readPosition = () => {
    const root = viewport(), rootTop = windowGeometry.bounds(root).top;
    const border = windowGeometry.inset(root);
    return {
      scrollTop: position(root, rootTop, border),
      anchor: scanAnchor(
        anchorable,
        false,
        rootTop + border,
        windowGeometry.height(root),
      ),
    };
  };
  const sync = (
    demand = positionOwner?.openingDemand(),
  ) => {
    if (disposed || !container) return;
    // An opening with no acquired root prefix is not demand for the head.
    if (demand === null) return;
    const root = viewport(), viewportHeight = windowGeometry.height(root);
    projectedTop = typeof demand === "number" ? demand : demand?.top;
    let local: number;
    if (typeof demand === "number") {
      // At the tail a mounted descendant can be taller than its pending
      // measurement. Translate from the bottom; using a DOM top in the
      // estimated prefix can place the entire window past its last row.
      const bounds = windowGeometry.bounds(container);
      local = model.total() + demand - origin(root, bounds) - bounds.height;
      if (tailDemand) {
        tailDemand.local = local;
        tailDemand.viewportHeight = viewportHeight;
      } else tailDemand = { local, viewportHeight };
    } else if (demand) {
      tailDemand = undefined;
      const start = origin(root);
      const target = demand.source.id === path
        ? model.restore(demand.source.anchor)
        : undefined;
      local = Math.min(target ?? Infinity, demand.top - start);
    } else {
      // Connected rows whose bounds still match this window's measurements are
      // valid range witnesses while unrelated descendants hold geometry leases.
      const rootTop = windowGeometry.bounds(root).top;
      const border = windowGeometry.inset(root);
      const witness = scanAnchor(
        anchorable,
        true,
        rootTop + border,
        viewportHeight,
      );
      local = witness
        ? model.offset(witness.key)! + witness.offset
        : position(root, rootTop, border);
      tailDemand = undefined;
    }
    return fitDemand(local, viewportHeight);
  };
  const fitDemand = (local: number, viewportHeight: number) => {
    const available = viewportHeight + Math.min(0, local);
    const remaining = model.total() - Math.max(0, local);
    const start = Math.max(0, local);
    const size = Math.max(
      0,
      Math.min(
        available,
        // A zero-size collection inside the viewport still has a demanded
        // boundary. Keep its frontier mounted so it can acquire content.
        remaining === 0 ? available : remaining,
      ),
    );
    if (untrack(top) === start && untrack(height) === size) {
      // Native geometry can move past an incumbent even when the clipped
      // prefix interval has not changed. Recheck only while one is retained.
      if (retainingFootprint) refreshFootprint((revision) => revision + 1);
      return false;
    }
    setTop(start);
    setHeight(size);
    return true;
  };
  const pins = () => {
    // Range and consumer retention observe the same measurement-lease revision.
    void version();
    void pinRevision();
    return [
      ...props.pinned ?? [],
      ...contexts(),
      ...selected(),
      ...reveals(),
      ...attachmentLeases.keys(),
      ...insertionPins(),
      ...reflow(),
      ...measuring.keys(),
      ...focus() ? [focus()!] : [],
      ...all() ?? (parent?.materialized() ? props.keys : []),
    ];
  };
  let releasePins: (() => void) | undefined;
  let retainedPins: string[] = [];
  createEffect(() => [...new Set(pins())], (next) => {
    const keys = reconcileKeyed(retainedPins, next, (key) => key);
    if (keys === retainedPins) return;
    const release = props.onPins?.(keys);
    releasePins?.();
    releasePins = release || undefined;
    retainedPins = keys;
  });
  createEffect(
    () => ({ keys: props.keys, ready: ready(), pins: pins() }),
    ({ keys, ready, pins }) => {
      if (!ready) return;
      const next = [...keys], included = dataKeys(), held = new Set(pins);
      for (
        const key of currentKeys ?? []
      ) {
        if (
          props.retainExcluded !== false && held.has(key) && !included.has(key)
        ) next.push(key);
      }
      if (
        currentKeys?.length === next.length &&
        currentKeys.every((key, i) => key === next[i])
      ) return;
      const initialized = !!currentKeys;
      transaction(() => {
        const previous = currentKeys;
        // Translate the last materialized window in the new key order before
        // Solid can mount from a stale numeric top. This is not new demand.
        const frontier = initialized ? model.anchor(top()) : undefined;
        if (initialized) {
          positionOwner?.remap(path, (anchor) => {
            if (
              included.has(anchor.key) && anchorable(anchor.key)
            ) return anchor;
            const at = previous?.indexOf(anchor.key) ?? -1;
            const measuredNeighbor = (key: string) =>
              included.has(key) && anchorable(key) &&
              elements.get(key)?.isConnected && model.measured(key) &&
              !measuring.has(key);
            const neighbor = previous?.slice(at + 1).find((key) =>
              measuredNeighbor(key)
            ) ?? [...previous?.slice(0, at) ?? []].reverse().find((key) =>
              measuredNeighbor(key)
            );
            const base = neighbor ? rowStart(neighbor) : undefined;
            return neighbor && base !== undefined
              ? { key: neighbor, offset: viewport().scrollTop - base }
              : undefined;
          });
        }
        changing();
        if (intrinsic() && !initialized) {
          // Establish complete-content intrinsic geometry once, before retiring
          // any of it. Afterwards only source/lane/font revisions renew it.
          // Constrained reading lanes already have stable inline geometry.
          model.clearInline();
          renewFootprint(next);
        } else if (intrinsic()) {
          renewFootprint(next.filter((key) => !model.measured(key)));
        }
        model.update(
          next,
          (key) =>
            estimates.get(props.role?.(key) ?? "row") ?? props.estimate ?? 1,
        );
        currentKeys = next;
        const translated = model.restore(frontier);
        if (translated !== undefined) setTop(Math.max(0, translated));
        refresh();
        if (!initialized) sync();
        positionOwner?.layout();
      });
      if (!initialized && initialPosition) {
        void positionOwner?.navigate(() => {
          if (disposed) {
            throw new DOMException("Viewport retired", "AbortError");
          }
          const top = (model.restore(initialPosition.anchor) ??
            initialPosition.scrollTop) + origin();
          return { start: top, end: top, measured: true };
        }, { align: "start" }).catch((error) => {
          if (!isCancellation(error)) throw error;
        }).finally(() => {
          restoring = false;
          remember();
        });
      }
    },
  );
  const demand = (retained: readonly string[] = []) => {
    void version();
    return model.range(
      top(),
      height(),
      props.overscan ?? (borrowed ? 0 : LIST_OVERSCAN),
      [...pins(), ...retained],
    );
  };
  function connectedFootprint(key: string) {
    const element = elements.get(key);
    if (element?.isConnected && container.contains(element)) {
      return windowGeometry.bounds(element);
    }
  }
  function demandedViewport() {
    const root = viewport(), rect = windowGeometry.bounds(root);
    // Opening/Follow can demand a prospective scroll position. Project the
    // native clip, not the prefix interval capped by unmeasured row sizes.
    const shift = projectedTop === undefined
      ? 0
      : projectedTop - windowGeometry.position(root);
    const top = rect.top + windowGeometry.inset(root) + shift;
    return {
      top,
      bottom: top + windowGeometry.height(root),
      left: rect.left,
      right: rect.right,
    };
  }
  let priorLayout: WindowLayout = windowLayout(model, untrack(demand));
  const [painted, publishPainted] = createStore(priorLayout);
  createEffect(() => {
    void footprintRevision();
    return { observed: demand(), live: dataKeys() };
  }, ({ observed, live }) => {
    // At the existing keyed DOM publication cut, a retiring row still has
    // its real footprint. This preserves its lifetime, not a measurement or
    // lease: admission, measurement completion and consumers use demand().
    const retained = retainMountedRows(
      priorLayout.range.visibleKeys,
      observed.visibleKeys,
      live,
      connectedFootprint,
      demandedViewport,
    );
    retainingFootprint = retained.length > 0;
    const next = windowLayout(
      model,
      retainingFootprint ? demand(retained) : observed,
      priorLayout,
    );
    if (priorLayout === next) return;
    const previous = priorLayout;
    priorLayout = next;
    publishPainted((draft) => {
      if (next.range !== previous.range) draft.range = next.range;
      if (next.items !== previous.items) draft.items = next.items;
      if (next.after !== previous.after) draft.after = next.after;
      if (next.inlineSize !== previous.inlineSize) {
        draft.inlineSize = next.inlineSize;
      }
    });
  });
  if (props.onPaintChange) {
    createEffect(() => ({ range: painted.range, ready: ready() }), () => {
      props.onPaintChange?.();
    });
  }
  createEffect(
    () => ready() && !!(props.onPosition || props.onRange),
    (reports) => {
      if (!reports || !positionOwner) return;
      return positionOwner.subscribeSnapshot(() => {
        remember();
        props.onRange?.(demand().visibleKeys);
      });
    },
  );
  const keyFor = (target: EventTarget | null): string | undefined => {
    let element = target instanceof Node
      ? (target instanceof HTMLElement ? target : target.parentElement)
      : null;
    while (element && element !== container) {
      const key = element.dataset.virtualKey;
      if (key && elements.get(key) === element) return key;
      element = element.parentElement;
    }
  };
  let movingFocus: { key: string; control: HTMLElement } | undefined;
  let focusQueued = false, restoringFocus = false;
  const settleFocus = () => {
    if (focusQueued) return;
    focusQueued = true;
    afterFocusLayout(() => {
      focusQueued = false;
      const moved = movingFocus;
      movingFocus = undefined;
      if (disposed || !container.isConnected) return;
      if (
        moved && document.activeElement === document.body &&
        container.contains(moved.control) && keyFor(moved.control) === moved.key
      ) {
        restoringFocus = true;
        try {
          focusControl(moved.control, { preventScroll: true });
        } finally {
          restoringFocus = false;
        }
      }
      // Focus restoration dispatches focusin synchronously. Publish the final
      // native focus once, not the body observed before that restoration.
      setFocus(keyFor(document.activeElement));
    });
  };
  async function navigateKey(
    key: string,
    options: ViewportNavigation,
    anchor?: WindowAnchor,
    focus?: () => void,
  ) {
    if (!props.keys.includes(key)) {
      throw new Error("Item is no longer available");
    }
    setReveals((keys) => [...keys, key]);
    try {
      while (!positionOwner && !disposed) await frame();
      if (disposed) throw new DOMException("Viewport retired", "AbortError");
      await positionOwner!.navigate(() => {
        if (disposed) throw new DOMException("Viewport retired", "AbortError");
        if (!props.keys.includes(key)) {
          throw new Error("Item is no longer available");
        }
        const base = rowStart(key);
        if (base === undefined) return;
        const element = elements.get(key), start = base + (anchor?.offset ?? 0);
        return {
          start,
          end: anchor ? start : start + model.size(key),
          measured: !!element?.isConnected && !measuring.has(key) &&
            Math.abs(windowGeometry.bounds(element).height - model.size(key)) <
              .01,
          anchor: { id: path, key, start: base },
        };
      }, options);
      focus?.();
    } finally {
      setReveals((keys) => keys.filter((id) => id !== key));
    }
  }
  const paint: NonNullable<VirtualListControl["paint"]> = () => {
    const root = viewport(), rect = windowGeometry.bounds(root);
    const top = rect.top + windowGeometry.inset(root);
    const bounds = {
      top,
      left: rect.left,
      bottom: top + windowGeometry.height(root),
      right: rect.right,
    };
    const { start, end } = demand();
    return {
      virtualRange: { start, end, mounted: elements.size },
      intersects: [...elements.values()].some((element) =>
        element.isConnected &&
        intersectsViewport(windowGeometry.bounds(element), bounds)
      ),
    };
  };
  props.control?.({
    restore: (anchor) =>
      navigateKey(anchor.key, { align: "start", intent: "user" }, anchor),
    anchor: logicalAnchor,
    paint,
    reveal: (key, options) =>
      navigateKey(key, options ?? {}, undefined, options?.focus),
  });
  onSettled(() => {
    for (const [role, element] of samples) {
      estimates.set(role, element.getBoundingClientRect().height);
    }
    const root = viewport();
    // The constructor can run before the borrowed lane is connected. Do not
    // prune retained measurements under that transient width on first update.
    metrics = windowMetrics(document.documentElement, root.clientWidth);
    const lease = acquireViewport(root);
    positionOwner = lease.owner;
    beginMeasurement();
    const unregister = positionOwner.register({
      id: path,
      depth: path.split("/").length,
      distance: (anchor) => anchorDistance(anchor.offset),
      anchorable,
      anchor: logicalAnchor,
      prompt: props.livePrompt
        ? () => logicalAnchor(props.livePrompt)
        : undefined,
      trailingRow: props.livePrompt
        ? () => {
          const key = untrack(() => props.keys.at(-1));
          // Only a measured final row can witness optional early compensation.
          // Do not materialize it for this, or use a retained old tail node.
          if (key === undefined || key !== currentKeys?.at(-1)) return;
          const element = elements.get(key);
          if (
            element?.isConnected && container.contains(element) &&
            matchesMeasuredRow(key, windowGeometry.bounds(element).height)
          ) {
            return element;
          }
        }
        : undefined,
      extent: (key) => {
        const element = elements.get(key);
        return element?.isConnected
          ? element.getBoundingClientRect().height
          : undefined;
      },
      openingTop(anchor) {
        if (!anchor) {
          return currentKeys && (untrack(() => props.openingReady) ??
              !!currentKeys.length)
            ? model.total()
            : undefined;
        }
        if (model.offset(anchor.key) === undefined) return;
        return rowStart(anchor.key)! + anchor.offset;
      },
      resolve: (anchor, measured) => {
        const element = elements.get(anchor.key);
        if (!element?.isConnected) return;
        const bounds = windowGeometry.bounds(element);
        if (
          measured && (measuring.has(anchor.key) ||
            !matchesMeasuredRow(anchor.key, bounds.height))
        ) return;
        return rootOffset(bounds.top, viewport()) + anchor.offset;
      },
      retain: (anchor) => pin(anchor.key),
      insertionPins: setInsertionPins,
    });
    const releasePosition = positionOwner.subscribe(sync, flush);
    observer = new ResizeObserver((entries) => {
      // Observers only invalidate. Publishing inside each observer would scan
      // every sibling window once per child when a whole range mounts.
      metricsDirty = true;
      beginMeasurement();
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.virtualKey;
        if (key && elements.get(key) === entry.target) {
          if (!measuring.has(key)) measuring.set(key, 0);
        }
      }
      queueMeasurement();
    });
    observer.observe(root);
    observer.observe(container);
    for (const element of samples.values()) observer.observe(element);
    for (const element of elements.values()) observer.observe(element);
    const revealElement = (event: Event) => {
      const element = event.target, key = keyFor(element);
      if (!key || !(element instanceof HTMLElement)) return;
      const request = (event as CustomEvent<ViewportRevealRequest>).detail;
      if (request.settled) return;
      const release = pin(key);
      request.settled = positionOwner!.navigate(() => {
        const row = elements.get(key), base = rowStart(key);
        if (!row?.contains(element) || !element.isConnected) {
          throw new DOMException("Viewport target retired", "AbortError");
        }
        if (base === undefined) return;
        const bounds = element.getBoundingClientRect();
        const rowBounds = row.getBoundingClientRect();
        const start = base + bounds.top - rowBounds.top;
        return {
          start,
          end: start + Math.min(bounds.height, root.clientHeight),
          measured: !measuring.has(key) &&
            Math.abs(rowBounds.height - model.size(key)) < .01,
          anchor: { id: path, key, start: base },
        };
      }, { intent: "user", align: request.align }).finally(release);
    };
    const retain = (event: Event) => {
      const key = keyFor(event.target);
      if (!key) return;
      contextLeases.set(key, (contextLeases.get(key) ?? 0) + 1);
      setContexts([...contextLeases.keys()]);
      let retained = true;
      (event as CustomEvent<{ release: (() => void)[] }>).detail.release.push(
        () => {
          if (!retained) return;
          retained = false;
          const count = (contextLeases.get(key) ?? 1) - 1;
          if (count) contextLeases.set(key, count);
          else contextLeases.delete(key);
          setContexts([...contextLeases.keys()]);
        },
      );
    };
    const selection = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) {
        if (selectingAll) return;
        setSelected((previous) => reconcileKeyed(previous, [], (key) => key));
        setAll(undefined);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!container.isConnected || !range.intersectsNode(container)) {
        setSelected((previous) => reconcileKeyed(previous, [], (key) => key));
        return;
      }
      // Native Range is ordered even for reverse/Shift selection. A fully
      // intersecting child window pins its interior, not only endpoint rows.
      const a = keyFor(range.startContainer), b = keyFor(range.endContainer);
      const keys = currentKeys ?? [];
      const first = a ? keys.indexOf(a) : 0,
        last = b ? keys.indexOf(b) : keys.length - 1;
      setSelected((previous) =>
        reconcileKeyed(
          previous,
          keys.slice(Math.min(first, last), Math.max(first, last) + 1),
          (key) => key,
        )
      );
    };
    const selectAll = async (event: KeyboardEvent) => {
      if (
        parent || event.key.toLowerCase() !== "a" ||
        !(event.ctrlKey || event.metaKey) ||
        event.defaultPrevented || editableContent(event.target) ||
        (event.target instanceof HTMLElement &&
          event.target.closest("input,textarea"))
      ) return;
      event.preventDefault();
      selectingAll = true;
      const acquired = [...props.keys];
      setAll(acquired);
      do {
        await frame();
        if (acquired.some((key) => model.offset(key) === undefined)) {
          selectingAll = false;
          setAll(undefined);
          return;
        }
      } while (!disposed && ![...materializers].every((ready) => ready()));
      if (disposed) return;
      const first = elements.get(acquired[0]),
        last = elements.get(acquired.at(-1)!);
      if (!first?.isConnected || !last?.isConnected) {
        selectingAll = false;
        setAll(undefined);
        return;
      }
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, last.childNodes.length);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      selectingAll = false;
    };
    container.addEventListener("otk-context-retain", retain);
    container.addEventListener("otk-viewport-reveal", revealElement);
    container.addEventListener("keydown", selectAll);
    document.addEventListener("selectionchange", selection);
    sync();
    remember();
    setReady(true);
    queueMeasurement();
    return () => {
      observer?.disconnect();
      unregister();
      releasePosition();
      cancelMeasurement?.();
      cancelMeasurement = undefined;
      lease.release();
      positionOwner = undefined;
      container.removeEventListener("otk-context-retain", retain);
      container.removeEventListener("otk-viewport-reveal", revealElement);
      container.removeEventListener("keydown", selectAll);
      document.removeEventListener("selectionchange", selection);
    };
  });
  function Item(input: { key: string }) {
    let element!: HTMLDivElement;
    const native = nativeAttributes(() =>
      props.itemAttributes?.(input.key) ?? {}
    );
    const releaseMeasurement = holdMeasurement(input.key);
    onCleanup(() => {
      releaseMeasurement();
      measuring.delete(input.key);
    });
    function Content() {
      return untrack(() => props.render(input.key));
    }
    onSettled(() => {
      elements.set(input.key, element);
      observer?.observe(element);
      releaseMeasurement();
      positionOwner?.reconcileAfterDOM();
      return () => {
        observer?.unobserve(element);
        elements.delete(input.key);
        measuring.delete(input.key);
      };
    });
    return (
      <div
        ref={[(value) => {
          element = value;
        }, native.ref]}
        data-virtual-key={input.key}
        class="otk-virtual-item"
        role="listitem"
        {...native.attributes}
      >
        <Viewport
          value={{
            element: viewport,
            materialized: () =>
              !!parent?.materialized() || !!all()?.includes(input.key),
            intrinsic,
            measurements,
            materializers,
            hold: () => holdMeasurement(input.key),
            pin: () => pin(input.key),
            path: `${path}/${encodeURIComponent(input.key)}`,
          }}
        >
          <Content />
        </Viewport>
      </div>
    );
  }
  function Rows() {
    const rows = mapArray(() => painted.items, (item) => (
      <>
        <div
          class="otk-virtual-space"
          aria-hidden="true"
          style={{ height: `${item().before}px` }}
        />
        <Item key={item().key} />
      </>
    ), { keyed: (item) => item.key });
    let rendered: ReturnType<typeof rows> | undefined;
    const reconcile = () => {
      const next = rows();
      // mapArray preserves its output for unchanged key order. Capture the
      // live control only as a new keyed sequence is handed to the renderer.
      if (rendered !== next && container?.isConnected) {
        const control = document.activeElement;
        if (control instanceof HTMLElement && container.contains(control)) {
          const key = keyFor(control);
          if (key !== undefined) {
            movingFocus = { key, control };
            settleFocus();
          }
        }
      }
      rendered = next;
      return next;
    };
    return <>{reconcile()}</>;
  }
  onCleanup(() => {
    disposed = true;
    movingFocus = undefined;
    for (const [id, resolve] of frameWaits) {
      cancelAnimationFrame(id);
      resolve();
    }
    frameWaits.clear();
    cancelMeasurement?.();
    releaseParentMeasurement?.();
    releaseGeometryMeasurement?.();
    measuring.clear();
    materializers.delete(materializedReady);
    releasePins?.();
    elements.clear();
  });
  return (
    <Viewport
      value={{
        element: viewport,
        materialized,
        intrinsic,
        measurements,
        materializers,
        hold: parent?.hold,
        pin: parent?.pin,
        path,
      }}
    >
      <ScrollRegion
        ref={(element) => {
          container = element;
          props.focusTarget?.(element);
        }}
        id={props.id}
        borrowed={borrowed}
        frameClass={props.frameClass}
        class={`otk-virtual-list ${borrowed ? "otk-virtual-borrowed" : ""} ${
          props.class ?? ""
        }`}
        role={props.listRole ?? "list"}
        tabindex={props.focusTarget ? -1 : undefined}
        aria-activedescendant={props.activeDescendant}
        aria-label={props.label}
        data-acquired-count={props.keys.length}
        onFocusIn={(event) => {
          if (!restoringFocus) {
            movingFocus = undefined;
            setFocus(keyFor(event.target));
          }
        }}
        onFocusOut={(event) => {
          // The browser reports a destination for an intentional transfer, but
          // none when DOM reconciliation temporarily detaches the control.
          if (event.relatedTarget) movingFocus = undefined;
          settleFocus();
        }}
      >
        <div class="otk-virtual-measure" aria-hidden="true">
          <For each={props.samples ?? []} keyed={(s) => s.role}>
            {(sample) => (
              <div
                ref={(element) => samples.set(sample().role, element)}
                class={sample().class}
              />
            )}
          </For>
        </div>
        <div
          class="otk-virtual-inline"
          aria-hidden="true"
          style={{ "inline-size": `${painted.inlineSize}px` }}
        />
        <Rows />
        <div
          class="otk-virtual-space"
          aria-hidden="true"
          style={{ height: `${painted.after}px` }}
        />
      </ScrollRegion>
    </Viewport>
  );
}
