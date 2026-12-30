// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createImagePreview,
  observeImagePreview,
} from "../components/image-preview.ts";

Deno.test("image preview observes zoomed image extents through the existing viewport owner and releases both leases", () => {
  const viewport = {} as HTMLDivElement;
  const image = {} as HTMLImageElement;
  const calls: unknown[] = [];
  const release = observeImagePreview(viewport, image, (element) => {
    calls.push(element);
    return {
      owner: {
        observe(content) {
          calls.push(content);
          return () => calls.push("content released");
        },
      },
      release() {
        calls.push("viewport released");
      },
    };
  });
  assertEquals(calls, [viewport, image]);
  release();
  assertEquals(calls, [
    viewport,
    image,
    "content released",
    "viewport released",
  ]);
});

Deno.test("image preview owns fit, actual size, zoom, panning and source retirement", () => {
  const image = {
    naturalWidth: 1280,
    naturalHeight: 800,
    clientWidth: 400,
  } as HTMLImageElement;
  const captured: number[] = [];
  const viewport = {
    clientWidth: 400,
    clientHeight: 250,
    scrollWidth: 1280,
    scrollHeight: 800,
    scrollLeft: 20,
    scrollTop: 10,
    setPointerCapture(id: number) {
      captured.push(id);
    },
    scrollTo(left: number, top: number) {
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  } as HTMLDivElement;
  const owner = createImagePreview({
    image: () => image,
    viewport: () => viewport,
    name: () => "test.png",
  });
  owner.source("https://example.test/test.png");
  owner.loaded();
  owner.geometry({
    width: 400,
    height: 250,
    wide: 1280,
    content: 800,
    left: 20,
    top: 10,
  });
  owner.control({
    scrollTo(left, top) {
      viewport.scrollTo(left, top);
    },
  });
  assertEquals([owner.state.width, owner.state.height, owner.state.scale], [
    1280,
    800,
    null,
  ]);
  owner.scaleBy(1.25);
  assertEquals(owner.state.scale, 500 / 1280);
  owner.size(1);
  assertEquals(owner.state.scale, 1);
  const pointer = (x: number, y: number) =>
    ({ pointerId: 7, button: 0, clientX: x, clientY: y }) as PointerEvent;
  owner.startPan(pointer(100, 100));
  owner.pan(pointer(50, 75));
  assertEquals(captured, [7]);
  assertEquals([viewport.scrollLeft, viewport.scrollTop], [70, 35]);
  owner.endPan();
  assertEquals(owner.state.drag, undefined);
  owner.size(null);
  assertEquals(owner.state.scale, null);
  owner.source("data:image/png;base64,AAAA");
  assertEquals([owner.state.width, owner.state.height, owner.state.tabUrl], [
    0,
    0,
    undefined,
  ]);
});
