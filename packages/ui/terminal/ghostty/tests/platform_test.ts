// SPDX-License-Identifier: MIT
import { assertEquals, assertThrows } from "@std/assert";
import { terminalRepeat, terminalTimeout } from "../../effects.ts";
import { createTerminalLayout, terminalListeners } from "../platform.ts";

Deno.test("Ghostty layout owns current CSS and hit-test geometry", () => {
  let size = { clientWidth: 640, clientHeight: 320 };
  let reads = 0;
  const canvas = {
    getBoundingClientRect: () => ({
      left: ++reads,
      right: reads + 640,
      top: 8,
      bottom: 328,
      width: 640,
      height: 320,
    }),
  };
  const scrollbar = {
    getBoundingClientRect: () => ({
      left: 632,
      right: 642,
      top: 8,
      bottom: 320,
      width: 10,
      height: 312,
    }),
  };
  const mount = {
    get clientWidth() {
      return size.clientWidth;
    },
    get clientHeight() {
      return size.clientHeight;
    },
  };
  const layout = createTerminalLayout(mount, canvas, scrollbar);
  assertEquals(layout.size(), { width: 640, height: 320 });
  assertEquals(layout.canvasBounds().left, 1);
  assertEquals(layout.canvasBounds().left, 2);
  assertEquals(layout.scrollbarBounds().height, 312);
  size = { clientWidth: 0, clientHeight: 0 };
  assertEquals(layout.size(), { width: 0, height: 0 });
});

Deno.test("Ghostty timing effects replace deadlines and retire native work", async () => {
  const resize = terminalTimeout();
  const selection = terminalRepeat();
  const calls: string[] = [];
  resize.schedule(() => calls.push("obsolete"));
  await new Promise<void>((resolve) => {
    resize.schedule(() => {
      calls.push(resize.active ? "still active" : "settled");
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    selection.schedule(() => {
      calls.push(selection.active ? "scroll" : "not repeating");
      selection.cancel();
      resolve();
    });
  });
  resize.schedule(() => calls.push("retired"));
  resize.cancel();
  // Drain a later task to ensure neither canceled slot can call back.
  await new Promise<void>((resolve) => resize.schedule(resolve));
  assertEquals(calls, ["settled", "scroll"]);
});

Deno.test("Ghostty input listener lifetime releases exact native targets", () => {
  const input = new EventTarget();
  const window = new EventTarget();
  const inputEvents = terminalListeners();
  const received: EventTarget[] = [];
  const capture = (event: Event) => received.push(event.currentTarget!);
  assertThrows(() =>
    inputEvents.listen(input, ["keydown", capture], ["contextmenu", capture])
  );
  input.dispatchEvent(new Event("keydown"));
  assertEquals(received, []);
  inputEvents.listen(input, ["keydown", capture]);
  const release = inputEvents.listen(window, ["keydown", capture, {
    capture: true,
  }]);
  input.dispatchEvent(new Event("keydown"));
  window.dispatchEvent(new Event("keydown"));
  assertEquals(received, [input, window]);
  release();
  input.dispatchEvent(new Event("keydown"));
  window.dispatchEvent(new Event("keydown"));
  assertEquals(received, [input, window, input]);
  inputEvents.release();
  input.dispatchEvent(new Event("keydown"));
  window.dispatchEvent(new Event("keydown"));
  assertEquals(received.length, 3);
});
