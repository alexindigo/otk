// SPDX-License-Identifier: LGPL-3.0-only
import {
  reconcileKeyed,
  type TranscriptInsertion,
  type WindowAnchor,
} from "@otk/client";
import { isCancellation } from "@otk/protocol";
import { editableContent } from "../keyboard/ownership.ts";

/** Acknowledge committed UI only after the browser has had a paint opportunity. */
export function createAfterPaint() {
  const frames = new Set<number>();
  let stopped = false;
  const schedule = (apply: () => void) => {
    if (stopped) return;
    const id = requestAnimationFrame(() => {
      frames.delete(id);
      apply();
    });
    frames.add(id);
  };
  return {
    afterPaint: (accepted: () => void) => schedule(() => schedule(accepted)),
    stop() {
      stopped = true;
      for (const id of frames) cancelAnimationFrame(id);
      frames.clear();
    },
  };
}

export interface ViewportRevealRequest {
  align?: ViewportNavigation["align"];
  settled?: Promise<void>;
}

/** State-only changes never claim the viewport, even if they open a fold. */
export function discloseInViewport(
  element: HTMLElement | undefined,
  open: boolean,
  setOpen: (open: boolean) => void,
  user: boolean,
  trigger?: HTMLElement,
) {
  const target = open ? element : trigger;
  if (user && target) {
    const request: ViewportRevealRequest = open ? {} : { align: "nearest" };
    target.dispatchEvent(
      new CustomEvent("otk-viewport-reveal", {
        bubbles: true,
        detail: request,
      }),
    );
    void request.settled?.catch((error) => {
      if (!isCancellation(error)) throw error;
    });
  }
  setOpen(open);
}

/** One DOM measurement boundary reports native source identities, never reply counts. */
export function sourceViewport(
  viewport: HTMLElement,
  order: () => readonly string[],
  change: (range: { first: string; last: string } | undefined) => void,
) {
  const ids = new Map<Element, string>(), visible = new Set<Element>();
  let scheduled: number | undefined, disposed = false, previous = "";
  const publish = () => {
    scheduled = undefined;
    if (disposed) return;
    const ranks = new Map(order().map((id, index) => [id, index]));
    const sources = [
      ...new Set([...visible].map((element) => ids.get(element)!)),
    ]
      .filter((id) => ranks.has(id)).sort((a, b) =>
        ranks.get(a)! - ranks.get(b)!
      );
    const first = sources[0],
      last = sources.at(-1),
      key = JSON.stringify([first, last]);
    if (key === previous) return;
    previous = key;
    change(first && last ? { first, last } : undefined);
  };
  const refresh = () => {
    if (!disposed && scheduled === undefined) {
      scheduled = requestAnimationFrame(publish);
    }
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    refresh();
  }, { root: viewport });
  return {
    attach(element: HTMLElement, id: string) {
      ids.set(element, id);
      observer.observe(element);
      return () => {
        observer.unobserve(element);
        ids.delete(element);
        visible.delete(element);
        refresh();
      };
    },
    dispose() {
      disposed = true;
      if (scheduled !== undefined) cancelAnimationFrame(scheduled);
      observer.disconnect();
      ids.clear();
      visible.clear();
      change(undefined);
    },
  };
}

export interface ViewportGeometry {
  id: string;
  depth: number;
  /** Rank the captured anchor without measuring the window again. */
  distance?(anchor: WindowAnchor): number;
  anchorable?(key: string): boolean;
  anchor(anchorable?: (key: string) => boolean): WindowAnchor | undefined;
  /** Opening restoration requires a connected row with measured positive extent. */
  resolve(anchor: WindowAnchor, measured?: boolean): number | undefined;
  retain?(anchor: WindowAnchor): () => void;
  /** Connected, actual extent, never a virtual estimate. */
  extent?(key: string): number | undefined;
  /** Layout-transaction demand for rows inserted at the current prompt. */
  insertionPins?(keys: readonly string[]): void;
  prompt?(): WindowAnchor | undefined;
  /** Optional DOM identity for early compensation under leases, never settlement. */
  trailingRow?(): HTMLElement | undefined;
  /** Opening readiness (no anchor), or an acquired anchor's demand coordinate. */
  openingTop?(anchor?: WindowAnchor): number | undefined;
}
export interface ViewportTarget {
  start: number;
  end: number;
  measured: boolean;
  anchor?: { id: string; key: string; start: number };
}
export interface ViewportHistory {
  readonly appendRevision?: number;
  readonly first?: string;
  readonly last?: string;
  readonly exhausted: boolean;
}
export interface ViewportSnapshot {
  readonly newMessages: boolean;
  readonly revision: number;
  readonly scrollTop: number;
  readonly contentHeight: number;
  readonly distanceFromBottom: number;
  readonly viewportHeight: number;
  readonly following: boolean;
  readonly history: ViewportHistory;
}
interface ViewportPaintMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}
export interface ViewportNavigation {
  align?: "center" | "nearest" | "start";
  intent?: "user";
}
export interface SessionOpened {
  source?: Attachment;
}
type WindowDemand = number | { source: Attachment; top: number } | null;
// Existing observation-only callbacks may return an incidental value (e.g.
// Array.push). Only an explicit true acknowledges progress in opening layout.
type DemandListener = (demand?: WindowDemand) => unknown;
type Measurement = () => unknown;
export interface ViewportPosition {
  following(): boolean;
  acceptsVerticalInput(overflowOnly?: boolean): boolean;
  input(top: number | { delta: number }): void;
  /** Reveal the range's caret rectangle in this scrollport, without following. */
  revealCaret(caret: Range): void;
  snapshot(): ViewportSnapshot;
  /** A sample for the paint witness, never an in-flight position. */
  paintMetrics(): ViewportPaintMetrics | undefined;
  subscribeSnapshot(change: (snapshot: ViewportSnapshot) => void): () => void;
  history(value: ViewportHistory): void;
  latest(ready: (signal: AbortSignal) => Promise<void>): Promise<void>;
  /** Route plain End on this scrollport to its transcript's live-tail command. */
  bindEnd(action: () => boolean): () => void;
  /** Acquire a return source only while this remains the current navigation. */
  restore(
    ready: (signal: AbortSignal) => Promise<void>,
    apply: () => Promise<void>,
  ): Promise<void>;
  follow(): void;
  sessionOpened(input: SessionOpened): void;
  openingDemand(): WindowDemand | undefined;
  keepAnchor(): void;
  bindTranscript(
    flow: HTMLElement,
    insertion?: () => TranscriptInsertion | undefined,
  ): () => void;
  layout(): void;
  reconcileAfterDOM(): void;
  transaction(change: () => void): void;
  measure(change: Measurement, settle?: () => void): () => void;
  hold(): () => void;
  register(geometry: ViewportGeometry): () => void;
  remap(
    id: string,
    change: (anchor: WindowAnchor) => WindowAnchor | undefined,
  ): void;
  subscribe(change: DemandListener, settle?: () => void): () => void;
  navigate(
    target: () => ViewportTarget | undefined,
    options?: ViewportNavigation,
  ): Promise<void>;
  observe(flow: HTMLElement): () => void;
  /** Publish box sizes to layout consumers without moving the reader. */
  observeBox(
    element: HTMLElement,
    change: (height: number) => void,
  ): () => void;
  dispose(): void;
}

type Attachment = { id: string; anchor: WindowAnchor };
type Read = { kind: "Read"; source?: Attachment; top?: number; opening?: true };
type Follow = { kind: "Follow"; prompt?: Attachment; opening?: true };
type Reading = Read | Follow;
type OpeningDecision =
  | { kind: "Wait" }
  | { kind: "Restore"; top: number }
  | { kind: "Fallback" }
  | { kind: "Follow" };
type Command =
  | {
    kind: "latest";
    ready: boolean;
    abort: AbortController;
    promise: Promise<void>;
    resolve(): void;
    reject(error: unknown): void;
  }
  | { kind: "restore"; abort: AbortController }
  | {
    kind: "reveal";
    target(): ViewportTarget | undefined;
    align: NonNullable<ViewportNavigation["align"]>;
    explicit: boolean;
    resolve(): void;
    reject(error: unknown): void;
  };
type ReaderIntent = Reading | {
  kind: "Navigate";
  command: Command;
  origin: Reading;
};
type Bridge = { source: Attachment; credit: number };

const positions = new WeakMap<
  HTMLElement,
  { owner: ViewportPosition; users: number }
>();

/** Borrowers of a root share its one position writer and its intent lifetime. */
export function acquireViewport(viewport: HTMLElement) {
  let entry = positions.get(viewport);
  if (!entry) {
    entry = { owner: createViewportPosition(viewport), users: 0 };
    positions.set(viewport, entry);
  }
  entry.users++;
  const current = entry;
  let live = true;
  return {
    owner: current.owner,
    release() {
      if (!live) return;
      live = false;
      if (--current.users === 0) {
        current.owner.dispose();
        positions.delete(viewport);
      }
    },
  };
}

/** Render the geometry owner's trailing extent as a single normal-flow child. */
function createRangeTrack(viewport: HTMLElement) {
  let element: HTMLElement | undefined;
  return {
    get present() {
      return element !== undefined;
    },
    fit(size: number) {
      if (!size) {
        if (!element) return false;
        element.remove();
        element = undefined;
        return true;
      }
      const block = `${size}px`;
      if (!element) {
        element = document.createElement("div");
        element.className = "otk-viewport-range";
        element.setAttribute("aria-hidden", "true");
        viewport.append(element);
      } else if (element.style.blockSize === block) {
        return false;
      }
      element.style.blockSize = block;
      return true;
    },
  };
}

export function shouldCompensateTail(input: {
  leases: number;
  sameTail: boolean;
  sameRevision: boolean;
  hasSource: boolean;
  hasTrack: boolean;
  hasInsertion: boolean;
}): boolean {
  return input.leases > 0 && input.sameTail && input.sameRevision &&
    !input.hasSource && !input.hasTrack && !input.hasInsertion;
}

function createViewportPosition(viewport: HTMLElement): ViewportPosition {
  const geometries = new Map<string, ViewportGeometry>();
  const listeners = new Map<DemandListener, (() => void) | undefined>();
  const snapshotListeners = new Set<(snapshot: ViewportSnapshot) => void>();
  const flows = new Map<HTMLElement, number>();
  let measurements = new Map<Measurement, (() => void) | undefined>();
  let measurementFrame: number | undefined, frame: number | undefined;
  let intent: ReaderIntent = { kind: "Read" };
  let disposed = false, applying = false, pending = true, publishing = false;
  let materializing = false;
  let postDOM = false;
  let changing = 0, leases = 0, revision = 0, publishedGeometry = -1;
  let tail = false;
  let retained: { id: string; key: string; release?: () => void } | undefined;
  let transcript: {
    flow: HTMLElement;
    insertion?: () => TranscriptInsertion | undefined;
  } | undefined;
  let committedTail:
    | { geometry: ViewportGeometry; row: HTMLElement }
    | undefined;
  let bridge: Bridge | undefined;
  const track = createRangeTrack(viewport);
  let consumed = 0;
  let insertionPins:
    | { window: ViewportGeometry; keys: readonly string[] }
    | undefined;
  let gesture:
    | { id: number; x: number; y: number; active: boolean }
    | undefined;
  let history: ViewportHistory = Object.freeze({ exhausted: false });
  let newMessages = false;
  let onEnd: (() => boolean) | undefined;
  const initial = capture();
  let observedTop = initial.top;
  let sampled:
    | { revision: number; facts: ReturnType<typeof capture> }
    | undefined;
  let snapshot: ViewportSnapshot = Object.freeze({
    revision: 0,
    newMessages,
    history,
    following: false,
    scrollTop: initial.top,
    contentHeight: initial.content,
    viewportHeight: initial.height,
    distanceFromBottom: Math.max(
      0,
      initial.content - initial.height - initial.top,
    ),
  });

  const reading = () => intent.kind === "Navigate" ? intent.origin : intent;
  const same = (a: Attachment | undefined, b: Attachment | undefined) =>
    !!a && !!b && a.id === b.id && a.anchor.key === b.anchor.key;
  const root = () => {
    for (const geometry of geometries.values()) {
      if (geometry.prompt) return geometry;
    }
  };
  const trailingRow = (geometry?: ViewportGeometry) => {
    const flow = transcript?.flow;
    if (!flow?.isConnected) return;
    const row = geometry?.trailingRow?.();
    if (row?.isConnected && flow.contains(row)) return row;
  };
  const sameCommittedTail = (geometry?: ViewportGeometry, row?: HTMLElement) =>
    committedTail && committedTail.geometry === geometry &&
    committedTail.row === row;
  function capture(
    flow?: HTMLElement,
    sampled?: { top: number; height: number; content: number },
    caret?: Range,
  ) {
    const top = sampled?.top ?? viewport.scrollTop;
    const height = sampled?.height ?? viewport.clientHeight;
    const content = sampled?.content ?? viewport.scrollHeight;
    const end = flow?.isConnected
      ? flow.getBoundingClientRect().bottom -
        viewport.getBoundingClientRect().top + top
      : content;
    return {
      top,
      height,
      content,
      end,
      maximum: Math.max(0, content - height),
      reveal: caret && {
        rect: caret.getBoundingClientRect(),
        viewport: viewport.getBoundingClientRect(),
      },
    };
  }
  const insertion = () => {
    const value = transcript?.insertion?.();
    return value && value.revision > consumed ? value : undefined;
  };
  const publishInsertionPins = () => {
    const entry = insertion();
    const source = intent.kind === "Read"
      ? intent.source
      : intent.kind === "Follow"
      ? intent.prompt
      : undefined;
    const window = source && entry?.kind === "live-commit" &&
        source.anchor.key === entry.prompt && entry.rows.length
      ? geometries.get(source.id)
      : undefined;
    const previous = insertionPins;
    if (!window?.insertionPins || entry?.kind !== "live-commit") {
      insertionPins = undefined;
      previous?.window.insertionPins?.([]);
      return;
    }
    const keys = reconcileKeyed(
      previous?.window === window ? previous.keys : undefined,
      entry.rows,
      (key) => key,
    );
    if (previous?.window === window && previous.keys === keys) return;
    insertionPins = { window, keys };
    if (previous && previous.window !== window) {
      previous.window.insertionPins?.([]);
    }
    window.insertionPins(keys);
  };
  const anchored = () => {
    const state = reading();
    return state.kind === "Read" ? state.source : bridge?.source;
  };
  const paintedPrompt = () => {
    const geometry = root(), anchor = geometry?.prompt?.();
    return geometry && anchor && { id: geometry.id, anchor };
  };
  const resolve = (source?: Attachment, measured?: boolean) =>
    source && geometries.get(source.id)?.resolve(source.anchor, measured);
  const opening = () =>
    intent.kind !== "Navigate" && intent.opening ? intent : undefined;
  const openingReady = () => root()?.openingTop?.() !== undefined;
  const openingDemand = (): WindowDemand | undefined => {
    const state = opening();
    if (!state) return;
    if (state.kind === "Follow") {
      return openingReady() ? capture().maximum : null;
    }
    const source = state.source;
    if (!source) return null;
    const top = geometries.get(source.id)?.openingTop?.(source.anchor);
    if (top === undefined) return null;
    return { source, top: Math.max(0, Math.min(top, capture().maximum)) };
  };
  const retain = (source = anchored()) => {
    if (
      retained?.id === source?.id && retained?.key === source?.anchor.key &&
      (retained?.release || !source || !geometries.has(source.id))
    ) {
      return;
    }
    const previous = retained;
    retained = source && {
      id: source.id,
      key: source.anchor.key,
      release: geometries.get(source.id)?.retain?.(source.anchor),
    };
    previous?.release?.();
  };
  const hasDescendant = (prefix: string) => {
    for (const id of geometries.keys()) {
      if (id.startsWith(prefix)) return true;
    }
    return false;
  };
  const captureAnchor = (): Attachment | undefined => {
    let best: Attachment | undefined, nearest = 0, depth = 0;
    for (const geometry of geometries.values()) {
      const anchor = geometry.anchor(geometry.anchorable);
      if (!anchor || geometry.anchorable?.(anchor.key) === false) continue;
      const prefix = `${geometry.id}/${encodeURIComponent(anchor.key)}/`;
      if (hasDescendant(prefix)) continue;
      const distance = geometry.distance?.(anchor) ?? 0;
      // Prefer the nearest row, then the deepest window. Equal candidates
      // keep registration order, as with the previous stable sort.
      if (!best || (distance - nearest || depth - geometry.depth) < 0) {
        best = { id: geometry.id, anchor };
        nearest = distance;
        depth = geometry.depth;
      }
    }
    return best;
  };
  const cancel = (reason = "Viewport intent superseded") => {
    if (intent.kind !== "Navigate") return;
    const { command, origin } = intent;
    intent = origin;
    const error = new DOMException(reason, "AbortError");
    if (command.kind !== "reveal") command.abort.abort(error);
    if (command.kind !== "restore") command.reject(error);
  };
  const abandonOpening = () => {
    if (!opening()) return;
    intent = { kind: "Read", source: captureAnchor() };
    retain();
  };
  function applyPosition(top: number, facts: ReturnType<typeof capture>) {
    const value = Math.round(Math.max(0, Math.min(top, facts.maximum)));
    if (facts.top === value) return false;
    viewport.scrollTop = value;
    observedTop = viewport.scrollTop;
    return true;
  }
  function compensateViewportResize() {
    if (
      disposed || applying || changing || intent.kind !== "Follow" ||
      intent.opening || !committedTail || bridge || track.present || insertion()
    ) return;
    const geometry = root();
    if (!sameCommittedTail(geometry, trailingRow(geometry))) return;
    const facts = capture();
    if (facts.height) applyPosition(facts.maximum, facts);
  }
  const releaseBridge = () => {
    bridge = undefined;
  };
  const supersedeRange = () => {
    consumed = insertion()?.revision ?? consumed;
    releaseBridge();
  };
  const schedule = () => {
    if (!disposed && frame === undefined) {
      frame = requestAnimationFrame(() => commit(true));
    }
  };
  const layout = () => {
    pending = true;
    revision++;
    schedule();
  };
  const currentSample = () =>
    sampled?.revision === revision ? sampled.facts : undefined;
  const notify = () => {
    if (publishing) return;
    publishing = true;
    queueMicrotask(() => {
      if (postDOM && !disposed) {
        postDOM = false;
        commit(true);
      }
      publishing = false;
      if (materializing && !disposed) {
        materializing = false;
        // Measure the natural tail before moving there. Using the clamped DOM
        // top for this demand can retire the tail descendants that must settle.
        const demandTop = owner.following() && !bridge && !insertion()
          ? (currentSample() ?? capture()).maximum
          : undefined;
        for (const change of listeners.keys()) change(demandTop);
      }
      if (disposed || pending || changing || leases) return;
      const facts = currentSample() ?? capture();
      const scrollTop = facts.top, viewportHeight = facts.height;
      const contentHeight = facts.content, following = intent.kind === "Follow";
      const distanceFromBottom = Math.max(
        0,
        contentHeight - viewportHeight - scrollTop,
      );
      if (following && !bridge) newMessages = false;
      if (
        publishedGeometry === revision && snapshot.scrollTop === scrollTop &&
        snapshot.contentHeight === contentHeight &&
        snapshot.viewportHeight === viewportHeight &&
        snapshot.following === following &&
        snapshot.newMessages === newMessages && snapshot.history === history
      ) return;
      publishedGeometry = revision;
      snapshot = Object.freeze({
        revision: snapshot.revision + 1,
        scrollTop,
        contentHeight,
        viewportHeight,
        distanceFromBottom,
        following,
        newMessages,
        history,
      });
      for (const change of snapshotListeners) change(snapshot);
      if (
        intent.kind === "Navigate" && intent.command.kind === "latest" &&
        intent.command.ready && !changing && !leases && !pending
      ) {
        const complete = intent.command;
        intent = { kind: "Follow", prompt: paintedPrompt() };
        complete.resolve();
        notify();
      }
    });
  };

  const drainMeasurements = () => {
    if (measurementFrame !== undefined) cancelAnimationFrame(measurementFrame);
    measurementFrame = undefined;
    const batch = measurements;
    measurements = new Map();
    const settlements = new Set<() => void>();
    let progressed = false;
    for (const [measure, settle] of batch) {
      if (measure() === true) progressed = true;
      if (settle) settlements.add(settle);
    }
    // Drain keyed updates after the read batch, not between sibling windows.
    for (const settle of settlements) settle();
    return progressed;
  };

  const decideOpening = (
    state: Reading,
    demand: WindowDemand | undefined,
  ): OpeningDecision => {
    if (state.kind === "Follow") {
      // Acquisition and settled range geometry are sufficient. An empty or
      // virtualized final key need not supply a connected row at the native end.
      return typeof demand === "number" && !leases
        ? { kind: "Follow" }
        : { kind: "Wait" };
    }
    const top = resolve(state.source, true);
    if (top !== undefined && Number.isFinite(top)) {
      return leases ? { kind: "Wait" } : { kind: "Restore", top };
    }
    return openingReady() ? { kind: "Fallback" } : { kind: "Wait" };
  };

  const settleOpening = (initial: Reading) => {
    // Demand borrows the prefix model to mount the next rows;
    // only the subsequent native sample can publish a position. A blocked
    // lease waits for its own invalidation, not a spin in this opportunity.
    let state = initial;
    while (!disposed && opening() === state) {
      const demand = openingDemand();
      let progressed = false;
      if (demand != null) {
        const settlements = new Set<() => void>();
        for (const [change, settle] of listeners) {
          if (change(demand) !== true) continue;
          progressed = true;
          if (settle) settlements.add(settle);
        }
        for (const settle of settlements) settle();
      }
      if (drainMeasurements()) progressed = true;
      if (progressed) continue;
      if (opening() !== state) return;
      const decision = decideOpening(state, demand);
      if (decision.kind !== "Fallback") return { state, decision };
      // Retire the failed restore before rerunning the same drain as cold
      // Follow. A late measurement cannot restore the abandoned source.
      intent = state = { kind: "Follow", opening: true };
      retain();
    }
  };
  const targetTop = (
    target: ViewportTarget,
    align: ViewportNavigation["align"],
    { top, height }: ReturnType<typeof capture>,
  ) => {
    return align === "center"
      ? (target.start + target.end - height) / 2
      : align === "start"
      ? target.start
      : target.start < top
      ? target.start
      : target.end > top + height
      ? target.end - height
      : top;
  };

  function commit(openingOpportunity = false) {
    const initial = opening();
    // Transactions can run inside the framework's own DOM reconciliation.
    // Only its post-DOM callback (or the frame fallback) can drain more DOM.
    if (initial && !openingOpportunity) return;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (disposed || applying || changing) return;
    let facts = capture();
    if (!facts.height) return;
    applying = true;
    try {
      publishInsertionPins();
      let restoredTop: number | undefined;
      if (initial) {
        const settled = settleOpening(initial);
        if (!settled || opening() !== settled.state) return;
        // Reconcile callbacks from the drain were already included here.
        postDOM = false;
        if (settled.decision.kind === "Wait") return;
        if (settled.decision.kind === "Restore") {
          restoredTop = settled.decision.top;
        }
        settled.state.opening = undefined;
        facts = capture();
      }
      const current = intent, state = reading(), at = revision;
      const command = current.kind === "Navigate" ? current.command : undefined;
      let target: ViewportTarget | undefined;
      if (command?.kind === "reveal") {
        try {
          target = command.target();
        } catch (error) {
          intent = state;
          command.reject(error);
        }
      }
      const admitted = insertion();
      const geometry = root();
      const live =
        admitted?.kind === "live-commit" && current.kind !== "Navigate"
          ? admitted
          : undefined;
      const prompt = state.kind === "Read" ? state.source : state.prompt;
      const isPrompt = live && prompt && geometry?.id === prompt.id &&
        live.prompt === prompt.anchor.key;
      let earned = 0;
      if (isPrompt && (!bridge || same(bridge.source, prompt))) {
        const sizes = live.rows.map((row) => geometry.extent?.(row));
        if (
          sizes.every((size): size is number => size !== undefined) &&
          (restoredTop ?? resolve(prompt)) !== undefined
        ) earned = Math.round(sizes.reduce((sum, size) => sum + size, 0));
      } else if (admitted) consumed = admitted.revision;

      const follow = state.kind === "Follow" ||
        (command?.kind === "latest" && command.ready);
      const source = bridge?.source ?? (earned ? prompt : undefined);
      const credit = (bridge?.credit ?? 0) + earned;
      const attachment = state.kind === "Read" ? state.source : source;
      let sampledAt = at;
      const attached = restoredTop ?? resolve(attachment);
      // A geometry callback that joins a synchronous DOM revision invalidates
      // the root sample; ordinary geometry probes only read it.
      if (sampledAt !== revision) {
        facts = capture();
        sampledAt = revision;
      }
      const row = follow || committedTail ? trailingRow(geometry) : undefined;
      const sameTail = sameCommittedTail(geometry, row);
      if (!sameTail) committedTail = undefined;
      // The same committed root and row can opt into early compensation only
      // while leases are held. They have no authority over Follow settlement.
      const compensateTail = shouldCompensateTail({
        leases,
        sameTail: !!sameTail,
        sameRevision: at === revision,
        hasSource: !!source,
        hasTrack: track.present,
        hasInsertion: !!insertion(),
      });
      let wanted = command?.kind === "latest" && command.ready
        ? facts.maximum
        : target
        ? targetTop(
          target,
          command?.kind === "reveal" ? command.align : undefined,
          facts,
        )
        : attached ??
          (follow && (!leases || compensateTail)
            ? facts.maximum
            : state.kind === "Read"
            ? state.top
            : undefined);
      let trackChanged = false;
      if (source && credit) {
        const { end } = capture(transcript?.flow, facts);
        const maximum = Math.max(0, Math.round(end) - facts.height);
        const top = source === attachment && at === revision
          ? attached
          : resolve(source);
        const shortfall = top === undefined
          ? undefined
          : Math.round(top) - maximum;
        if (shortfall !== undefined && shortfall <= 0 && !leases) {
          releaseBridge();
          trackChanged = track.fit(0);
          if (follow) wanted = maximum;
        } else if (shortfall !== undefined) {
          const extra = Math.min(credit, Math.max(0, shortfall));
          trackChanged = track.fit(
            extra ? Math.max(0, facts.height + maximum + extra - end) : 0,
          );
        }
        if (live && earned && !leases && shortfall !== undefined) {
          consumed = live.revision;
          if (shortfall > 0) bridge = { source, credit };
        }
      } else if (track.present && !admitted) trackChanged = track.fit(0);
      // Fitting the track can change the native range and clamp the prior top.
      if (trackChanged || sampledAt !== revision) {
        facts = capture();
        sampledAt = revision;
      }
      const wrote = wanted !== undefined && applyPosition(wanted, facts);
      const positioned = wrote ? viewport.scrollTop : facts.top;
      sampled = { revision: sampledAt, facts: { ...facts, top: positioned } };
      // This is the single materialization notification. It follows the position
      // write and can open measurement leases, but not another intent.
      materializing = true;
      notify();
      if (at !== revision || leases || current !== intent) {
        if (pending || at !== revision) schedule();
        return;
      }
      pending = false;
      if (
        follow && !target && wanted === facts.maximum && !bridge &&
        !track.present && !insertion() && geometry && row &&
        positioned === facts.maximum
      ) committedTail = { geometry, row };
      if (command?.kind === "reveal" && target?.measured) {
        const anchor = target.anchor;
        const top = command.explicit ? positioned : facts.top;
        intent = !command.explicit ? state : {
          kind: "Read",
          source: anchor &&
              geometries.get(anchor.id)?.anchorable?.(anchor.key) !== false
            ? {
              id: anchor.id,
              anchor: { key: anchor.key, offset: top - anchor.start },
            }
            : captureAnchor(),
        };
        command.resolve();
      } else if (
        state.kind === "Read" && (state.top !== undefined || !state.source)
      ) {
        const source = captureAnchor();
        if (source) {
          state.source = source;
          state.top = undefined;
        }
      } else if (state.kind === "Follow" && !bridge && !insertion()) {
        state.prompt = paintedPrompt();
      }
      retain();
      notify();
      if (
        command?.kind === "reveal" && !target?.measured && current === intent
      ) schedule();
    } finally {
      publishInsertionPins();
      applying = false;
    }
  }

  const input = (target: number | { delta: number }, canFollow = true) => {
    const facts = capture();
    const end = track.present
      ? capture(transcript?.flow, facts).end
      : facts.content;
    const old = reading();
    const before = old.kind === "Read" ? old.top ?? facts.top : facts.top;
    const source = old.kind === "Read" && !old.opening
      ? (pending ? old.source : captureAnchor() ?? old.source)
      : captureAnchor();
    const requested = typeof target === "number"
      ? target
      : before + target.delta;
    cancel();
    supersedeRange();
    const maximum = track.present
      ? Math.max(0, Math.round(end) - facts.height)
      : facts.maximum;
    if (canFollow && tail && requested >= maximum && requested >= before) {
      intent = { kind: "Follow" };
    } else {
      const top = Math.max(0, Math.min(requested, maximum));
      const displaced = source && {
        id: source.id,
        anchor: {
          key: source.anchor.key,
          offset: source.anchor.offset + top - before,
        },
      };
      intent = { kind: "Read", source: displaced, top };
    }
    retain();
    layout();
  };
  // Actual events supply displacement, not an inferred scrollTop mismatch or
  // a flag waiting for an unrelated native scroll/scrollend notification.
  const scoped = (event: Event, overflowOnly = false) => {
    if (event.defaultPrevented) return false;
    for (const element of event.composedPath()) {
      const port = element as HTMLElement;
      const position = positions.get(port)?.owner;
      if (!position) continue;
      const accepts = position.acceptsVerticalInput(overflowOnly);
      if (port === viewport) return accepts;
      if (accepts) return false;
    }
    return false;
  };
  const editable = (event: Event) =>
    editableContent(event.target) ||
    (event.target instanceof Element &&
      !!event.target.closest("input,textarea,select"));
  const transcriptWheel = (event: WheelEvent) => {
    if (
      !scoped(event, true) || editable(event) || event.ctrlKey ||
      event.metaKey ||
      !event.deltaY ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ) return;
    const unit = event.deltaMode === 2
      ? capture().height
      : event.deltaMode === 1
      ? 16
      : 1;
    event.preventDefault();
    input({ delta: event.deltaY * unit }, event.deltaY > 0);
  };
  const key = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    // An explicit End targets the live transcript, not a native animation's
    // snapshot of the range before an in-flow dock resizes this scrollport.
    if (
      event.key === "End" && event.target === viewport && !event.isComposing &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      onEnd?.()
    ) {
      event.preventDefault();
      return;
    }
    if (
      !scoped(event) || editable(event) || event.altKey || event.metaKey ||
      event.ctrlKey ||
      (event.target instanceof Element &&
        event.target.closest("button,a,summary,[role=button],[role=menuitem]"))
    ) return;
    const facts = capture(), page = facts.height;
    const line = event.key === "ArrowUp" || event.key === "ArrowDown" ? 16 : 0;
    const delta = event.key === "ArrowUp"
      ? -line
      : event.key === "ArrowDown"
      ? line
      : event.key === "PageUp"
      ? -page
      : event.key === "PageDown"
      ? page
      : event.key === " "
      ? (event.shiftKey ? -page : page)
      : undefined;
    if (delta === undefined && event.key !== "Home" && event.key !== "End") {
      return;
    }
    event.preventDefault();
    input(
      delta === undefined
        ? (event.key === "Home" ? 0 : facts.maximum)
        : { delta },
      delta === undefined ? event.key === "End" : delta > 0,
    );
  };
  const touchStart = (event: TouchEvent) => {
    if (!scoped(event) || editable(event) || event.touches.length !== 1) return;
    const { identifier: id, clientX: x, clientY: y } = event.touches[0];
    gesture = { id, x, y, active: false };
  };
  const touchMove = (event: TouchEvent) => {
    // A capture-phase touch owner can claim the move after our touchstart
    // (for example, when a long press becomes a reorder). Yield the gesture.
    if (event.defaultPrevented) {
      gesture = undefined;
      return;
    }
    if (!gesture || event.touches.length !== 1 || !event.cancelable) return;
    const touch = event.touches[0], delta = gesture.y - touch.clientY;
    if (
      touch.identifier !== gesture.id || !delta ||
      (!gesture.active &&
        Math.abs(delta) <= Math.abs(gesture.x - touch.clientX))
    ) return;
    event.preventDefault();
    gesture.y = touch.clientY;
    gesture.active = true;
    input({ delta }, delta > 0);
  };
  const touchEnd = () => gesture = undefined;
  function adoptNativePosition() {
    const { top, maximum } = capture();
    const before = Math.min(observedTop, maximum);
    observedTop = top;
    // Layout clamps and the owner's own writes aren't new positions.
    if (top === before) return;
    const previous = anchored();
    const source = (pending ? undefined : captureAnchor()) ?? (previous && {
      id: previous.id,
      anchor: {
        key: previous.anchor.key,
        offset: previous.anchor.offset + top - before,
      },
    });
    cancel();
    supersedeRange();
    intent = { kind: "Read", source, top };
    retain();
    layout();
  }
  const scroll = () => {
    sampled = undefined;
    if (!transcript && !tail) {
      adoptNativePosition();
      // Materialize the new visible range even with measurements pending.
      materializing = true;
    } else if (pending) {
      // Transcript input already handles intent; wait for its own settlement.
      return;
    }
    notify();
  };
  const boxReaders = new Map<Element, (height: number) => void>();
  const observer = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      boxReaders.get(target)?.(contentRect.height);
    }
    if (entries.some(({ target }) => !boxReaders.has(target))) layout();
    // The new root range is already observable. Repair the committed tail
    // now, but leave materialization and settlement to the layout commit.
    if (entries.some(({ target }) => target === viewport)) {
      compensateViewportResize();
    }
  });
  const mutations = new MutationObserver(() => {
    if (disposed || !flows.size || postDOM) return;
    // Passive changes may arrive in several tasks before the same paint.
    // Follow in a virtual window has its own keyed settlement. Non-window tail
    // growth and a retained reading anchor still need immediate compensation.
    layout();
    if (anchored() || owner.following() && !root()) commit(true);
  });
  const observeMutations = () => {
    mutations.disconnect();
    for (const flow of flows.keys()) {
      mutations.observe(flow, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
  };
  observer.observe(viewport);
  viewport.addEventListener("scroll", scroll, { passive: true });
  viewport.addEventListener("keydown", key);
  viewport.addEventListener("touchstart", touchStart, { passive: true });
  viewport.addEventListener("touchmove", touchMove, { passive: false });
  viewport.addEventListener("touchend", touchEnd);
  viewport.addEventListener("touchcancel", touchEnd);

  const owner: ViewportPosition = {
    acceptsVerticalInput: (overflowOnly = false) =>
      (!overflowOnly && (tail || geometries.size > 0)) || capture().maximum > 0,
    following: () =>
      intent.kind === "Follow" ||
      intent.kind === "Navigate" && intent.command.kind === "latest" &&
        intent.command.ready,
    input: (top) => input(top),
    revealCaret(caret) {
      const { top, height, reveal } = capture(undefined, undefined, caret);
      if (!height || !reveal?.rect.height) return;
      const { rect, viewport: { top: start } } = reveal;
      const end = start + height;
      if (rect.top < start) input(top + rect.top - start, false);
      else if (rect.bottom > end) input(top + rect.bottom - end, false);
    },
    snapshot: () => snapshot,
    paintMetrics() {
      // A registered window may have materialized at the new extent while
      // the native viewport still sits at its old, clamped offset. It cannot
      // supply a paint verdict until the position transaction settles.
      if (changing || leases || (root() && (pending || opening()))) return;
      const { top, height, content } = capture();
      return { scrollTop: top, scrollHeight: content, clientHeight: height };
    },
    subscribeSnapshot(change) {
      snapshotListeners.add(change);
      return () => snapshotListeners.delete(change);
    },
    history(value) {
      if (
        history.first === value.first && history.last === value.last &&
        history.exhausted === value.exhausted &&
        history.appendRevision === value.appendRevision
      ) return;
      if (
        !owner.following() &&
        (value.appendRevision ?? 0) > (history.appendRevision ?? 0)
      ) newMessages = true;
      history = Object.freeze({ ...value });
      notify();
    },
    latest(ready) {
      if (intent.kind === "Navigate" && intent.command.kind === "latest") {
        return intent.command.promise;
      }
      if (disposed) {
        return Promise.reject(
          new DOMException("Viewport retired", "AbortError"),
        );
      }
      cancel();
      abandonOpening();
      const command = {
        ...Promise.withResolvers<void>(),
        kind: "latest" as const,
        abort: new AbortController(),
        ready: false,
      };
      intent = { kind: "Navigate", command, origin: reading() };
      supersedeRange();
      void (async () => {
        try {
          await ready(command.abort.signal);
          if (intent.kind !== "Navigate" || intent.command !== command) return;
          tail = true;
          command.ready = true;
          layout();
        } catch (error) {
          if (intent.kind !== "Navigate" || intent.command !== command) return;
          intent = intent.origin;
          command.reject(error);
        }
      })();
      return command.promise;
    },
    bindEnd(action) {
      onEnd = action;
      return () => {
        if (onEnd === action) onEnd = undefined;
      };
    },
    async restore(ready, apply) {
      if (disposed) return;
      cancel();
      abandonOpening();
      const abort = new AbortController();
      const request = {
        kind: "Navigate" as const,
        command: { kind: "restore" as const, abort },
        origin: reading(),
      };
      intent = request;
      supersedeRange();
      try {
        await ready(abort.signal);
        if (intent !== request || disposed) return;
        intent = request.origin;
        await apply();
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      } finally {
        if (intent === request) intent = request.origin;
      }
    },
    follow() {
      cancel();
      supersedeRange();
      tail = true;
      intent = { kind: "Follow" };
      retain();
      layout();
    },
    sessionOpened({ source }) {
      if (disposed) return;
      cancel();
      supersedeRange();
      committedTail = undefined;
      gesture = undefined;
      tail = true;
      newMessages = false;
      history = Object.freeze({ exhausted: false });
      intent = source
        ? { kind: "Read", source, opening: true }
        : { kind: "Follow", opening: true };
      retain();
      owner.reconcileAfterDOM();
      schedule();
    },
    openingDemand,
    keepAnchor() {
      cancel();
      const source = captureAnchor();
      supersedeRange();
      intent = { kind: "Read", source };
      retain();
      layout();
    },
    bindTranscript: (flow, readInsertion) => {
      const binding = { flow, insertion: readInsertion };
      transcript = binding;
      committedTail = undefined;
      consumed = readInsertion?.()?.revision ?? 0;
      // Transcript insertion and tail-follow transactions need displacement
      // before native geometry can clamp or change their retained read source.
      viewport.addEventListener("wheel", transcriptWheel, { passive: false });
      const release = owner.observe(flow);
      return () => {
        release();
        if (transcript === binding) {
          viewport.removeEventListener("wheel", transcriptWheel);
          transcript = undefined;
          committedTail = undefined;
        }
      };
    },
    layout,
    reconcileAfterDOM() {
      if (disposed || postDOM) return;
      postDOM = true;
      pending = true;
      revision++;
      notify();
    },
    transaction(change) {
      changing++;
      pending = true;
      revision++;
      try {
        if (changing === 1) publishInsertionPins();
        change();
      } finally {
        if (!--changing) commit();
      }
    },
    measure(change, settle) {
      const scheduled = measurements;
      scheduled.set(change, settle);
      measurementFrame ??= requestAnimationFrame(() => {
        measurementFrame = undefined;
        if (disposed || !measurements.size) return;
        if (opening()) commit(true);
        else owner.transaction(drainMeasurements);
      });
      return () => scheduled.delete(change);
    },
    hold() {
      leases++;
      pending = true;
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        leases--;
        layout();
      };
    },
    register(geometry) {
      if (geometries.has(geometry.id)) {
        throw new Error(`Duplicate viewport geometry: ${geometry.id}`);
      }
      geometries.set(geometry.id, geometry);
      if (anchored()?.id === geometry.id) retain();
      layout();
      return () => {
        geometries.delete(geometry.id);
        if (insertionPins?.window === geometry) insertionPins = undefined;
        if (committedTail?.geometry === geometry) committedTail = undefined;
        if (retained?.id === geometry.id) {
          retained.release?.();
          retained = undefined;
        }
        layout();
      };
    },
    remap(id, change) {
      const state = reading(), source = anchored();
      if (source?.id !== id) return;
      const anchor = change(source.anchor);
      const next =
        anchor && geometries.get(id)?.anchorable?.(anchor.key) !== false
          ? { id, anchor }
          : undefined;
      if (state.kind === "Read") state.source = next;
      if (bridge && !same(bridge.source, next)) releaseBridge();
      retain();
    },
    subscribe(change, settle) {
      listeners.set(change, settle);
      return () => listeners.delete(change);
    },
    navigate(target, { align = "nearest", intent: explicit } = {}) {
      if (disposed) {
        return Promise.reject(
          new DOMException("Viewport retired", "AbortError"),
        );
      }
      // A transcript's observations do not get a navigation port. The optional
      // implicit form is for initial position of a standalone, non-live list.
      if (!explicit && (intent.kind === "Navigate" || anchored())) {
        return Promise.resolve();
      }
      cancel();
      abandonOpening();
      const command = {
        ...Promise.withResolvers<void>(),
        kind: "reveal" as const,
        explicit: explicit === "user",
        target,
        align,
      };
      intent = { kind: "Navigate", command, origin: reading() };
      supersedeRange();
      layout();
      return command.promise;
    },
    observe(flow) {
      flows.set(flow, (flows.get(flow) ?? 0) + 1);
      observer.observe(flow);
      observeMutations();
      layout();
      return () => {
        const count = (flows.get(flow) ?? 1) - 1;
        if (count) flows.set(flow, count);
        else {
          flows.delete(flow);
          if (flow !== viewport) observer.unobserve(flow);
          observeMutations();
        }
      };
    },
    observeBox(element, change) {
      boxReaders.set(element, change);
      observer.observe(element);
      return () => {
        boxReaders.delete(element);
        if (!flows.has(element) && element !== viewport) {
          observer.unobserve(element);
        }
      };
    },
    dispose() {
      disposed = true;
      cancel("Viewport retired");
      committedTail = undefined;
      releaseBridge();
      track.fit(0);
      retained?.release?.();
      retained = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (measurementFrame !== undefined) {
        cancelAnimationFrame(measurementFrame);
      }
      measurements.clear();
      observer.disconnect();
      boxReaders.clear();
      mutations.disconnect();
      geometries.clear();
      listeners.clear();
      snapshotListeners.clear();
      flows.clear();
      viewport.removeEventListener("scroll", scroll);
      viewport.removeEventListener("wheel", transcriptWheel);
      viewport.removeEventListener("keydown", key);
      viewport.removeEventListener("touchstart", touchStart);
      viewport.removeEventListener("touchmove", touchMove);
      viewport.removeEventListener("touchend", touchEnd);
      viewport.removeEventListener("touchcancel", touchEnd);
    },
  };
  return owner;
}

/** The selection supplies the root; descendants only borrow this existing owner. */
export function followViewport(
  viewport: HTMLElement,
  flow: HTMLElement,
  range?: () => void,
  insertion?: () => TranscriptInsertion | undefined,
  endAction?: () => boolean,
  opened?: SessionOpened,
) {
  const lease = acquireViewport(viewport), owner = lease.owner;
  const releaseFlow = owner.bindTranscript(flow, insertion);
  const releaseRange = range ? owner.subscribe(range) : () => {};
  const releaseEnd = endAction && owner.bindEnd(endAction);
  if (opened) owner.sessionOpened(opened);
  else owner.follow();
  return {
    following: owner.following,
    snapshot: owner.snapshot,
    paintMetrics: owner.paintMetrics,
    subscribeSnapshot: owner.subscribeSnapshot,
    history: owner.history,
    latest: owner.latest,
    restore: owner.restore,
    readRevealedWork: owner.keepAnchor,
    follow: owner.follow,
    acceptedSend: owner.follow,
    dispose() {
      releaseEnd?.();
      releaseRange();
      releaseFlow();
      lease.release();
    },
  };
}
