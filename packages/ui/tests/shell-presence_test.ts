// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createEffect, createRoot, flush } from "solid-js";
import { createShellPresence, livePresence } from "../state/presence.ts";

function verifyLivePresence() {
  let hasFocus = false;
  let visibilityState: DocumentVisibilityState = "hidden";
  const doc = {
    hasFocus: () => hasFocus,
    get visibilityState() {
      return visibilityState;
    },
  };
  assertEquals(livePresence(doc), { focused: false, visible: false });
  hasFocus = true;
  assertEquals(livePresence(doc), { focused: true, visible: false });
  visibilityState = "visible";
  assertEquals(livePresence(doc), { focused: true, visible: true });
  hasFocus = false;
  assertEquals(livePresence(doc), { focused: false, visible: true });
}

function verifyShellPresence() {
  let hasFocus = false;
  let visibilityState: DocumentVisibilityState = "visible";
  const doc = {
    hasFocus: () => hasFocus,
    get visibilityState() {
      return visibilityState;
    },
  };
  createRoot((dispose) => {
    try {
      const presence = createShellPresence(doc);
      const observed: Array<{ focused: boolean; visible: boolean }> = [];
      createEffect(
        () => {
          presence.track();
          return presence.read();
        },
        (value) => {
          observed.push(value);
        },
      );
      flush();
      assertEquals(observed, [{ focused: false, visible: true }]);

      // Window regains OS focus without a window.focus event (e.g. Wayland/niri).
      // read() immediately returns live focused: true without waiting for signals.
      hasFocus = true;
      assertEquals(presence.read(), { focused: true, visible: true });

      // User interaction reconciles the cached signal and wakes the view effect.
      presence.reconcile(false);
      flush();
      assertEquals(observed.length, 2);
      assertEquals(observed.at(-1), { focused: true, visible: true });

      // Subsequent interactions while already synced and seen do not churn the effect.
      presence.reconcile(false);
      flush();
      assertEquals(observed.length, 2);

      // Interaction while an unseen finish persists wakes the effect to retry ack.
      presence.reconcile(true);
      flush();
      assertEquals(observed.length, 3);
      assertEquals(observed.at(-1), { focused: true, visible: true });

      // Blur still reports focused: false and triggers a reactive update.
      hasFocus = false;
      presence.observe();
      flush();
      assertEquals(observed.length, 4);
      assertEquals(observed.at(-1), { focused: false, visible: true });

      // Hiding the tab reports visible: false.
      visibilityState = "hidden";
      presence.observe();
      flush();
      assertEquals(observed.length, 5);
      assertEquals(observed.at(-1), { focused: false, visible: false });
    } finally {
      dispose();
    }
  });
}

function verifyPresenceSubscription() {
  let hasFocus = false;
  let visibilityState: DocumentVisibilityState = "visible";
  const doc = {
    hasFocus: () => hasFocus,
    get visibilityState() {
      return visibilityState;
    },
  };
  createRoot((dispose) => {
    try {
      const presence = createShellPresence(doc);
      let notified = 0;
      const release = presence.subscribe(() => void notified++);
      presence.observe();
      assertEquals(notified, 0, "unchanged presence does not notify");
      hasFocus = true;
      presence.observe();
      assertEquals(notified, 1, "focus change notifies");
      presence.reconcile(false);
      assertEquals(notified, 1, "a seen interaction does not notify");
      presence.reconcile(true);
      assertEquals(notified, 2, "an interaction with unseen work notifies");
      visibilityState = "hidden";
      presence.observe();
      assertEquals(notified, 3, "visibility change notifies");
      release();
      hasFocus = false;
      presence.observe();
      assertEquals(notified, 3, "a released listener is not notified");
    } finally {
      dispose();
    }
  });
}

if (import.meta.main) {
  verifyLivePresence();
  verifyShellPresence();
  verifyPresenceSubscription();
} else {
  Deno.test("2.314 shell presence reads live document focus/visibility and reconciles on interaction", async () => {
    // Exercise Solid's client reactivity; its default Deno export is for SSR.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    assertEquals(result.code, 0);
  });
}
