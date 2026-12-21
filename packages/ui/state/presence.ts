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
  const observe = () => {
    const next = livePresence(doc);
    setVisible(next.visible);
    setFocused(next.focused);
  };
  return {
    read: () => livePresence(doc),
    track() {
      focused();
      visible();
      pulse();
    },
    observe,
    reconcile(hasUnseen: boolean) {
      observe();
      if (hasUnseen) setPulse((count) => count + 1);
    },
  };
}
