// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal } from "solid-js";

export interface PresenceSnapshot {
  focused: boolean;
  visible: boolean;
}

/** Live browser presence snapshot; avoids stale cached focus/visibility signals. */
export function livePresence(
  doc: Pick<Document, "hasFocus" | "visibilityState"> = document,
): PresenceSnapshot {
  return {
    focused: doc.hasFocus(),
    visible: doc.visibilityState === "visible",
  };
}

/** Reactive presence bridge: subscribes view effects to focus, visibility and
 * interaction updates while reading live document state so missed window
 * events cannot freeze seen acknowledgement. */
export function createShellPresence(
  doc: Pick<Document, "hasFocus" | "visibilityState"> = document,
) {
  const initial = livePresence(doc);
  const [visible, setVisible] = createSignal(initial.visible);
  const [focused, setFocused] = createSignal(initial.focused);
  const [pulse, setPulse] = createSignal(0);
  const listeners = new Set<() => void>();
  let last = initial;
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const observe = () => {
    const next = livePresence(doc);
    setVisible(next.visible);
    setFocused(next.focused);
    const changed = next.visible !== last.visible ||
      next.focused !== last.focused;
    last = next;
    if (changed) notify();
  };
  return {
    read: () => livePresence(doc),
    track() {
      focused();
      visible();
      pulse();
    },
    /** Notified when focus or visibility changes, or an interaction finds
     * unseen work: the same changes that wake `track()` readers. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observe,
    reconcile(hasUnseen: boolean) {
      observe();
      if (hasUnseen) {
        setPulse((count) => count + 1);
        notify();
      }
    },
  };
}
